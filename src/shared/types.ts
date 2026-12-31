/** Types shared by the server and the web app. */

import type { EcosystemId } from "./health.ts";

/** Product name; also set in package.json and index.html. */
export const APP_NAME = "redpaw";
/** Where the source, issues and license live. */
export const REPO_URL = "https://github.com/lukasz-migas/redpaw";

/**
 * Apps the "open in" buttons can launch. A fixed list on purpose: the API never runs a command
 * that comes from a request or from the config file.
 */
export const EDITORS = { vscode: "VS Code", cursor: "Cursor", zed: "Zed", pycharm: "PyCharm" } as const;
export const TERMINALS = { terminal: "Terminal", iterm: "iTerm", ghostty: "Ghostty", warp: "Warp" } as const;
export type EditorId = keyof typeof EDITORS;
export type TerminalId = keyof typeof TERMINALS;

/** Coding agents "Hand to agent" can start in a terminal (ADR 0027). */
export const AGENTS = { claude: "Claude Code", codex: "Codex" } as const;
export type AgentId = keyof typeof AGENTS;
/** Terminals that cannot be given a command to run, so cannot start an agent. */
export const AGENT_TERMINAL_BLOCKERS: Partial<Record<TerminalId, string>> = {
  warp: "cannot be started with a command",
};

/** What a hand-off prompt is built from (ADR 0027). */
export type HandoffKind = "run" | "test" | "issue";

/** One failed test handed to an agent, as the run page shows it. */
export interface HandoffTest {
  /** The report it was read from, such as "pytest". */
  source: string;
  name: string;
  message: string;
}

/** Where AI summaries come from (ADR 0011). Off by default: a summary sends code to the provider. */
export const AI_PROVIDERS = {
  none: "Off",
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
  ollama: "Ollama",
} as const;
export type AiProviderId = keyof typeof AI_PROVIDERS;
/** Models the claude CLI accepts by alias; each follows the newest model of its family. */
export const CLAUDE_MODELS = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku" } as const;
export type ClaudeModelId = keyof typeof CLAUDE_MODELS;
/** Common models the codex CLI runs, by the names `codex --model` takes. */
export const CODEX_MODELS = {
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
} as const;
export type CodexModelId = keyof typeof CODEX_MODELS;
/** Common models the copilot CLI runs, by the names `copilot --model` takes. */
export const COPILOT_MODELS = {
  "claude-sonnet-5.5": "Claude Sonnet 5.5",
  "claude-opus-5.5": "Claude Opus 5.5",
  "claude-haiku-5.5": "Claude Haiku 5.5",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6-luna": "GPT-6 Luna",
} as const;
export type CopilotModelId = keyof typeof COPILOT_MODELS;
/** A provider and the model it runs, chosen separately for each AI feature. */
export interface AiChoice {
  provider: AiProviderId;
  /** Model the claude CLI runs. */
  claudeModel: ClaudeModelId;
  /** Model the codex CLI runs. */
  codexModel: CodexModelId;
  /** Model the copilot CLI runs. */
  copilotModel: CopilotModelId;
  /** Model Ollama runs, as `ollama list` names it; empty until one is chosen. */
  ollamaModel: string;
  /** Reasoning effort; "default" leaves it to the provider. */
  effort: AiEffort;
}

/** A commit message written by AI, for the commit form to fill in. */
export interface CommitDraft {
  title: string;
  /** Empty for a change the title says all about. */
  body: string;
  /** Who wrote it, for example "Claude Haiku". */
  provider: string;
}

/** How hard a model thinks before answering. Which levels apply depends on the provider (src/shared/ai.ts). */
export const AI_EFFORTS = {
  default: "Default",
  off: "Off",
  on: "On",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
} as const;
export type AiEffort = keyof typeof AI_EFFORTS;

/** Longest extra instruction text kept for one kind of summary. */
export const MAX_INSTRUCTIONS = 2000;

/** Actions the user can bind keys to, with what the settings call them. */
export const SHORTCUT_ACTIONS = {
  search: "Search the board",
  back: "Back to the previous page",
  newIssue: "New issue",
  explainFailure: "Explain a failed run with AI",
  writeCommitMessage: "Write the commit message with AI",
  refresh: "Refresh",
  settings: "Open settings",
  toggleTheme: "Switch light and dark",
  actionHistory: "Open the action history",
  retryQueue: "Open operations and the retry queue",
  nextRow: "Move to the next row of a list",
  previousRow: "Move to the previous row of a list",
  openRowOnGitHub: "Open the row moved to on GitHub",
  queueDone: "Mark the item moved to in Needs attention done",
  queueSnooze: "Snooze the item moved to in Needs attention",
  tickRow: "Select or unselect the issue or pull request moved to",
  tickedClose: "Close the selected issues as completed",
  tickedComment: "Comment on the selected issues",
  tickedLabels: "Change the labels of the selected issues",
  tickedAssignees: "Change the assignees of the selected issues",
  filter: "Filter the list of the tab shown",
  pickGroup: "Choose the repository group the board shows",
  goAttention: "Go to Needs attention",
  goLocal: "Go to Changes",
  goReviews: "Go to Reviews",
  goPulls: "Go to Pull requests",
  goDeps: "Go to Dependency updates",
  goIssues: "Go to Issues",
  goRepos: "Go to Repositories",
  goPins: "Go to Pinned workflows",
  goActivity: "Go to My activity",
  goReleases: "Go to Release train",
  repoWorktrees: "Show Worktrees",
  repoCommits: "Show Commits",
  repoPulls: "Show Pull requests",
  repoIssues: "Show Issues",
  repoActions: "Show Actions",
  repoRelease: "Show Release",
  repoHealth: "Show Health",
  repoInsights: "Show Insights",
  repoFilter: "Filter the current repository tab",
  repoPull: "Pull the repository shown",
  repoPush: "Push the repository shown",
  repoFetch: "Fetch the repository shown",
  repoFailedRun: "Open the latest failed run of the repository shown",
  repoOpenEditor: "Open the repository shown in the editor",
  repoOpenTerminal: "Open the repository shown in the terminal",
  issueEdit: "Edit the issue description",
  issueLabels: "Edit the issue labels",
  issueAssignees: "Edit the issue assignees",
  issueComment: "Write a comment on the issue",
  pullEdit: "Edit the pull request description",
  pullComment: "Write a comment on the pull request",
  pullConversation: "Show the conversation of the pull request",
  pullFiles: "Show the files changed by the pull request",
  pullChecks: "Show the checks of the pull request",
  pullViewed: "Mark the file moved to as viewed, or take the mark off",
  pullNextUnviewed: "Open the next file not viewed yet",
  pullNextThread: "Go to the next unresolved comment thread",
  pullApprove: "Approve the pull request, after asking",
  pullMerge: "Merge the pull request, after asking",
  pullNext: "Go to the next pull request of the list",
  pullPrevious: "Go to the previous pull request of the list",
  listOpen: "List the open pull requests or issues",
  listMerged: "List the merged pull requests",
  listClosed: "List the closed pull requests or issues",
  listAll: "List the pull requests or issues in any state",
  listCreated: "List only what you created, or everyone's again",
  listAssigned: "List only what is assigned to you, or everyone's again",
  listMerge: "Merge the selected pull requests, or else the one moved to, after asking",
} as const;
export type ShortcutAction = keyof typeof SHORTCUT_ACTIONS;

/**
 * Where a shortcut works: "any" everywhere, "repo" only on a repository page, "issue" only on an
 * issue page, "pull" only on a pull request page, "board" everywhere but a repository page, and
 * "list" where lists of pull requests and issues are: the board and a repository page. Two shortcuts
 * can share a key when no page has both.
 */
export type ShortcutScope = "any" | "board" | "repo" | "issue" | "pull" | "list";
/** The pages told apart by their shortcuts; "board" is every page but the other three. */
export type ShortcutPage = "board" | "repo" | "issue" | "pull";

/** The pages where the shortcuts of each scope work. */
const SCOPE_PAGES: Record<ShortcutScope, readonly ShortcutPage[]> = {
  any: ["board", "repo", "issue", "pull"],
  board: ["board", "issue", "pull"],
  repo: ["repo"],
  issue: ["issue"],
  pull: ["pull"],
  list: ["board", "repo"],
};

/** Where the shortcut of `action` works. */
export function shortcutScope(action: ShortcutAction): ShortcutScope {
  if (action.startsWith("repo")) return "repo";
  if (action.startsWith("issue")) return "issue";
  if (action.startsWith("pull")) return "pull";
  if (action.startsWith("list")) return "list";
  if (action.startsWith("go") || action.startsWith("queue") || action === "filter" || action === "pickGroup")
    return "board";
  return "any";
}

/** Whether the shortcut of `action` works on `page`. */
export function shortcutWorksOn(action: ShortcutAction, page: ShortcutPage): boolean {
  return SCOPE_PAGES[shortcutScope(action)].includes(page);
}

/** Whether two actions would both answer the same key on some page, so they cannot share one. */
export function shortcutsClash(a: ShortcutAction, b: ShortcutAction): boolean {
  return SCOPE_PAGES[shortcutScope(a)].some((page) => shortcutWorksOn(b, page));
}
/**
 * Keys bound to each action, as combos such as "mod+k" or "c" (see src/web/shortcuts.ts). An
 * action can have several, or none.
 */
export type Shortcuts = Record<ShortcutAction, string[]>;
export const DEFAULT_SHORTCUTS: Shortcuts = {
  search: ["mod+k", "/"],
  back: ["Backspace"],
  newIssue: ["n"],
  explainFailure: ["alt+e"],
  writeCommitMessage: ["alt+c"],
  refresh: [],
  settings: [],
  toggleTheme: [],
  actionHistory: [],
  retryQueue: [],
  nextRow: ["j"],
  previousRow: ["k"],
  openRowOnGitHub: ["o"],
  queueDone: ["d"],
  queueSnooze: ["z"],
  tickRow: ["x"],
  tickedClose: ["shift+c"],
  tickedComment: ["shift+r"],
  tickedLabels: ["shift+l"],
  tickedAssignees: ["shift+a"],
  filter: ["f"],
  pickGroup: ["g"],
  goAttention: [],
  goLocal: [],
  goReviews: [],
  goPulls: ["p"],
  goDeps: ["u"],
  goIssues: [],
  goRepos: [],
  goPins: [],
  goActivity: [],
  goReleases: ["t"],
  repoWorktrees: ["w"],
  repoCommits: ["c"],
  repoPulls: ["p"],
  repoIssues: ["i"],
  repoActions: ["a"],
  repoRelease: ["t"],
  repoHealth: ["h"],
  repoInsights: ["s"],
  repoFilter: ["f"],
  repoPull: [],
  repoPush: [],
  repoFetch: [],
  repoFailedRun: [],
  repoOpenEditor: [],
  repoOpenTerminal: [],
  issueEdit: ["e"],
  issueLabels: ["l"],
  issueAssignees: ["a"],
  issueComment: ["r"],
  pullEdit: ["e"],
  pullComment: ["r"],
  pullConversation: ["1"],
  pullFiles: ["2"],
  pullChecks: ["3"],
  pullViewed: ["v"],
  pullNextUnviewed: ["shift+v"],
  pullNextThread: ["c"],
  pullApprove: ["a"],
  pullMerge: ["m"],
  pullNext: ["shift+j"],
  pullPrevious: ["shift+k"],
  listOpen: ["1"],
  listMerged: ["2"],
  listClosed: ["3"],
  listAll: ["4"],
  listCreated: ["y"],
  listAssigned: ["shift+y"],
  listMerge: ["m"],
};

/** State of one git worktree (the main clone is also a worktree). */
export interface WorktreeState {
  path: string;
  /** Branch name, or null when HEAD is detached. */
  branch: string | null;
  /** Abbreviated commit id of HEAD, or null for a repo without commits. */
  head: string | null;
  /** Upstream branch, or null when none is configured or it is gone. */
  upstream: string | null;
  /** Commits not pushed: ahead of upstream, or not on any remote when there is no upstream. */
  ahead: number;
  behind: number;
  /** Tracked files with staged or unstaged changes. */
  changed: number;
  untracked: number;
  conflicted: number;
  isMain: boolean;
  /**
   * Main path of the separate clone this worktree belongs to, when the board shows it under the
   * row of another clone of the same repo. Set by `buildRows` only.
   */
  clone?: string;
  error?: string;
}

/** The local default branch while no worktree has it checked out, compared with its upstream. */
export interface IdleDefaultBranch {
  name: string;
  /** Abbreviated commit id of the branch. */
  head: string;
  /** Upstream branch, or null when none is configured or it is gone. */
  upstream: string | null;
  /** Full commit id of the upstream branch when it is on origin, as last fetched; null otherwise. */
  upstreamOid: string | null;
  ahead: number;
  behind: number;
}

/** A local clone together with all of its worktrees. */
export interface LocalRepo {
  /** Path of the main worktree. */
  path: string;
  name: string;
  /**
   * Whether the clone has an origin remote. Only the yes or no leaves the server: the URL can carry
   * credentials, so it is never sent to pages or paired devices.
   */
  origin: boolean;
  /** "owner/name" when origin points at github.com, otherwise null. */
  slug: string | null;
  worktrees: WorktreeState[];
  /**
   * The default branch (origin's, else main or master) when it exists locally and no worktree has
   * it checked out, so it can still be seen and pulled. Missing otherwise.
   */
  idleDefault?: IdleDefaultBranch;
  lastCommit: { subject: string; date: string } | null;
  error?: string;
}

export type CheckState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;
export type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;

/** Whether a pull request merges without conflicts; UNKNOWN while GitHub is still working it out. */
export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export interface PullSummary {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  createdAt: string;
  author: string | null;
  headRef: string;
  /** The branch it would merge into. */
  baseRef: string;
  reviewDecision: ReviewDecision;
  checks: CheckState;
  /** Logins of users whose review is requested (team requests are not expanded). */
  reviewRequested: string[];
  mergeable: Mergeable;
  /** The head commit, as GitHub last reported it. */
  headSha: string;
  /** GitHub's own auto-merge is on. */
  autoMerge: boolean;
  /** Its place in its GitHub stack; missing when it is in none. */
  stack?: StackPlace;
}

/** The place of a pull request in its GitHub stack, counted from 1 at the bottom. */
export interface StackPlace {
  position: number;
  size: number;
}

export interface IssueSummary {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  author: string | null;
  assignees: string[];
  labels: { name: string; color: string }[];
}

/** The states the issue browser of the board can show. */
export const ISSUE_STATES = ["open", "closed", "all"] as const;

/** The states the pull request browser of the board can show; "closed" leaves merged ones out. */
export const PULL_STATES = ["open", "merged", "closed", "all"] as const;

/**
 * The orders of the issue and pull request browsers, as GitHub search sorts: a field, then
 * `-asc` for the oldest or fewest first. The first is the default.
 */
export const SEARCH_SORTS = ["updated", "updated-asc", "created", "created-asc", "comments", "reactions"] as const;

export type SearchSort = (typeof SEARCH_SORTS)[number];

/** What the issue or pull request browser of the board asks GitHub search for. */
export interface SearchFilters<State extends string> {
  /** Slugs of the repos to search; at least one. */
  repos: string[];
  state: State;
  /** Free text, which may hold further GitHub search qualifiers. */
  text: string;
  label: string;
  /** A login, or `@me`. */
  assignee: string;
  /** A login, or `@me`. */
  author: string;
  /** Only items without a label (`no:label`); the label filter is then empty. */
  noLabel?: boolean;
  /** Only items without an assignee (`no:assignee`); the assignee filter is then empty. */
  noAssignee?: boolean;
  /** The order of the results; most recently updated first when missing. */
  sort?: SearchSort;
}

export type IssueFilters = SearchFilters<(typeof ISSUE_STATES)[number]>;
export type PullFilters = SearchFilters<(typeof PULL_STATES)[number]>;

/** An issue found by the issue browser. */
export interface FoundIssue extends IssueSummary {
  slug: string;
  state: "open" | "closed";
}

/** A pull request found by the pull request browser. */
export interface FoundPull extends Omit<FoundIssue, "state"> {
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  /** Of an open pull request, once read; missing for a closed one or when GitHub could not be asked. */
  mergeable?: Mergeable;
  /** The checks of its head, read and missing as `mergeable` is. */
  checks?: CheckState;
  /** Its place in its GitHub stack, read as `mergeable` is; also missing when it is in none. */
  stack?: StackPlace;
  /** GitHub policy and review details, read for the PR queue. Missing when the read is unavailable. */
  queue?: {
    headSha: string;
    baseRef: string;
    mergeState: string;
    reviewDecision: ReviewDecision;
    reviewRequests: number | null;
    autoMerge: boolean;
    canMerge: boolean;
  };
}

/** Results per page of the issue and pull request browsers. */
export const ISSUE_PAGE_SIZE = 50;

/** An assignee or author filter of the issue and pull request browsers: a GitHub login (a bot's too) or `@me`. */
export const LOGIN_FILTER = /^(@me|[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?)$/;

/** A qualifier in a browser's search text that would widen its search beyond the repos it names. */
export const SCOPE_QUALIFIER = /(?:^|[^\w-])-?(?:repo|org|user|owner):/i;

/** One page of the issue or pull request browser. */
export interface SearchPage<Item> {
  /** Matches of the search, of which GitHub hands out the first 1000 at most. */
  total: number;
  items: Item[];
  /** When GitHub was read, set for the PR queue so loading another page does not reset its age. */
  readAt?: number;
  /** Another page can be read; worked out from what GitHub counts, not from `items`. */
  hasMore: boolean;
  /** GitHub ran out of time and the results may miss some matches. */
  incomplete: boolean;
}
export type IssueSearchPage = SearchPage<FoundIssue>;
export type PullSearchPage = SearchPage<FoundPull>;

/** Why an item is in the viewer's inbox on the attention tab, with what the tab calls it. */
export const INBOX_REASONS = {
  assigned: "Assigned",
  "review-requested": "Review requested",
  mentioned: "Mentioned",
} as const;
export type InboxReason = keyof typeof INBOX_REASONS;

/** An open issue or pull request of a repo on the board that asks something of the viewer. */
export interface InboxItem {
  slug: string;
  number: number;
  kind: "issue" | "pull";
  title: string;
  url: string;
  updatedAt: string;
  author: string | null;
  /** Every reason it is in the inbox, in the order of INBOX_REASONS. */
  reasons: InboxReason[];
}

/** An unread GitHub issue notification for an assignment or @mention. */
export interface IssueNotification {
  threadId: string;
  reason: "assign" | "mention";
  /** Changes when the thread has been read on GitHub, before becoming unread again. */
  lastReadAt: string | null;
  slug: string;
  number: number;
  title: string;
}

/** A read of unread issue notifications, including board repos where the read found none. */
export interface IssueNotificationFeed {
  /** Repos covered by this read, by lower-cased slug. */
  repos: string[];
  items: IssueNotification[];
}

/** A saved filter of the attention tab: repos and inbox reasons to show. */
export interface AttentionFilter {
  name: string;
  /** Slugs of the repos it shows; empty for every repo. */
  repos: string[];
  /** Inbox reasons it shows; empty for every reason. */
  reasons: InboxReason[];
  /** Only inbox items not seen since they last changed. */
  unseen: boolean;
}

/**
 * A set of repos the user names, such as "imaging stack" or "work" (#112). A repo can be in
 * several. Picking a group narrows every board tab to its repos.
 */
export interface RepoGroup {
  name: string;
  /**
   * Board row keys (the lower-cased slug, or the path of a clone without GitHub), and "owner/*"
   * for every repo of an owner, including repos added later.
   */
  repos: string[];
}

/** An issue or pull request that a "#" typed in a text box can refer to. */
export interface Mention {
  number: number;
  title: string;
  kind: "issue" | "pull";
  state: "open" | "closed" | "merged";
}

/** What GitHub knows about a repo. */
export interface RemoteRepo {
  slug: string;
  url: string;
  isPrivate: boolean;
  isArchived: boolean;
  defaultBranch: string | null;
  /** The commit at the tip of the default branch on GitHub, which `defaultBranchChecks` belong to. */
  defaultBranchSha: string | null;
  defaultBranchChecks: CheckState;
  /** Most recently updated open PRs (capped); pullCount is the true total. */
  pulls: PullSummary[];
  pullCount: number;
  /** Most recently updated open issues (capped); issueCount is the true total. */
  issues: IssueSummary[];
  issueCount: number;
  /** Whether GitHub deletes a pull request's branch once it is merged; unknown until read. */
  deleteBranchOnMerge?: boolean;
  /** Whether the viewer may change the repo's settings on GitHub. */
  viewerCanAdminister?: boolean;
  error?: string;
  /** Set when the last refresh of this repo failed: the data is from an earlier one, and this says why. */
  stale?: string;
}

/** A pinned workflow: one workflow on one branch of one repo. */
export interface Pin {
  id: string;
  slug: string;
  workflowId: number;
  workflowName: string;
  branch: string;
}

export interface StepSummary {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  /** When the step started and finished (to the second), or null when it has not. */
  startedAt: string | null;
  completedAt: string | null;
}

export interface JobSummary {
  id: number;
  /** The run the job is part of, as GitHub names it. */
  runId?: number;
  /** The attempt that ran this job, when GitHub includes it. */
  runAttempt?: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  steps: StepSummary[];
}

export interface RunSummary {
  id: number;
  runNumber: number;
  /** queued, in_progress, completed, waiting, ... */
  status: string;
  /** success, failure, cancelled, skipped, ... or null while running. */
  conclusion: string | null;
  title: string;
  event: string;
  sha: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  /** Present only for runs that are still active. */
  jobs?: JobSummary[];
}

/** A recent run of any workflow of a repo, for the repo page. */
export interface RepoRun extends RunSummary {
  workflowId: number;
  workflowName: string;
  branch: string | null;
}

export interface PinState {
  pin: Pin;
  runs: RunSummary[];
  error?: string;
}

export interface Workflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

/** User settings, stored as JSON in the config folder. */
/** Default of `Config.worktreeFarBehind`. */
export const DEFAULT_FAR_BEHIND = 25;
/** Default of `Config.worktreeStaleDays`. */
export const DEFAULT_STALE_DAYS = 30;

export interface Config {
  /** Folders whose direct children are scanned for git repos. */
  roots: string[];
  /** Individually added repo paths. */
  repos: string[];
  /** "owner/name" repos tracked without a local clone. */
  remoteOnly: string[];
  /** Hidden repos, by slug or (for local-only repos) by path. */
  hidden: string[];
  /** Paths of clones found in `roots` that are left off the board; the folders stay on disk. */
  excluded: string[];
  pins: Pin[];
  /** App opened by "open in editor". */
  editor: EditorId;
  /** App opened by "open in terminal". */
  terminal: TerminalId;
  /** Who writes summaries of pull requests and failed runs. */
  summaryAi: AiChoice;
  /** Who writes commit messages, unless `commitUsesSummaryAi` is set. */
  commitAi: AiChoice;
  /** Commit messages come from the same provider, model and effort as summaries. */
  commitUsesSummaryAi: boolean;
  /** The user's own instructions, added to those for pull request summaries; may be empty. */
  pullInstructions: string;
  /** The user's own instructions, added to those for failed run summaries; may be empty. */
  runInstructions: string;
  /** The user's own instructions, added to those for commit messages; may be empty. */
  commitInstructions: string;
  /** Added to the built-in instructions for standups and release notes. */
  writingInstructions: string;
  /** Keyboard shortcuts of the board. */
  shortcuts: Shortcuts;
  /** Days without a change after which uncommitted work counts as forgotten. */
  forgottenDays: number;
  /** Kinds of forgotten work listed on the attention tab. */
  forgottenKinds: ForgottenKind[];
  /** Saved filters of the attention tab, for triage. */
  attentionFilters: AttentionFilter[];
  /** Named sets of repos that the board can be narrowed to, in the order the picker lists them. */
  groups: RepoGroup[];
  /** Expected GitHub release asset filenames, by lower-case repository slug. */
  releaseAssets?: Record<string, string[]>;
  /** Repo health checks that run (ADR 0023). */
  healthChecks: HealthCheckId[];
  /** Months after the last tag at which a repo's release counts as stale. */
  healthStaleMonths: number;
  /** The `requires-python` every repo should ask for, such as ">=3.10"; empty to use the board's most common. */
  healthPythonFloor: string;
  /** The Node `engines` every repo should ask for, such as ">=20"; empty to use the board's most common. */
  healthNodeFloor: string;
  /** Whether a merge from redpaw deletes the pull request's branch on GitHub by default (ADR 0026). */
  deleteBranchAfterMerge: boolean;
  /** Commits behind the default branch from which a worktree is marked as falling far behind. */
  worktreeFarBehind: number;
  /** Days without a commit after which a linked worktree is marked stale. */
  worktreeStaleDays: number;
  /**
   * Pull requests can be set to merge once their checks pass (ADR 0025): with GitHub's auto-merge
   * where branch protection waits for checks, otherwise by redpaw while a page is open.
   */
  mergeWhenGreen: boolean;
  /** Check the failed workflow rerun option by default when setting auto-merge. */
  rerunFailedOnAutoMerge: boolean;
  /** Whether a merge from redpaw then fast-forwards the default branch of the repo's local clones. On by default. */
  pullDefaultAfterMerge: boolean;
  /** Whether a merge from redpaw then removes the merged local branch and its worktree. Off by default. */
  pruneAfterMerge: boolean;
  /** "Hand to agent" on failed runs, failed tests and issues (ADR 0027). Off by default. */
  agentHandoff: boolean;
  /** The coding agent the hand-off dialog starts with. */
  agent: AgentId;
  /** The user's own instructions, added to those for handing a failed run or test to an agent. */
  agentRunInstructions: string;
  /** The user's own instructions, added to those for handing an issue to an agent. */
  agentIssueInstructions: string;
  /** Whether clones are fetched in the background while a page is open (ADR 0030). On by default. */
  autoFetch: boolean;
  /** Minutes between background fetches of each clone. */
  autoFetchMinutes: number;
  /** Port of the local server, read at startup; `REDPAW_PORT` wins. Set by hand in config.json. */
  port?: number;
}

export type ActivityKind = "commit" | "pull-opened" | "pull-merged" | "review" | "issue-opened" | "issue-closed";

/** One thing the user did, for the activity timeline. */
export interface ActivityItem {
  kind: ActivityKind;
  /** "owner/name", or the folder name of a clone without GitHub. */
  repo: string;
  title: string;
  /** When it happened, ISO 8601. */
  date: string;
  /** On GitHub, for pull requests and issues. */
  url: string | null;
  number: number | null;
  /** A commit: its full sha and the board row key of its clone. */
  sha: string | null;
  key: string | null;
  /** A commit: lines it added and deleted, and whether a remote-tracking branch has it. */
  additions?: number;
  deletions?: number;
  pushed?: boolean;
}

export interface Activity {
  items: ActivityItem[];
  /** Parts that could not be read, such as GitHub while signed out. */
  problems: string[];
}

/**
 * Where a repo stands in the release train: nothing since its tag, ready to tag, waiting for CI,
 * CI failing, waiting for an upstream repo it needs to be released first, or unknown because its
 * history could not be read (`error` says why), the clone is not at GitHub's commit, or no checks
 * are known for the commit it is at (`checksNote` says why).
 */
export type ReleaseState = "released" | "ready" | "pending" | "failing" | "blocked" | "unknown";

/**
 * How a repo releases, from its workflows (ADR 0020): CI makes the GitHub release when a tag is
 * pushed (`ci-release`), CI only publishes the package on a pushed tag (`ci-publish`), or neither.
 */
export type ReleaseMode = "ci-release" | "ci-publish" | "manual";

/** A package a repo publishes, from its pyproject.toml or package.json. */
export interface ReleasePackage {
  ecosystem: "python" | "npm";
  name: string;
  version: string | null;
}

/** A dependency between two repos on the board: the repo, its package and the version asked for. */
export interface ReleaseLink {
  key: string;
  name: string;
  /** The version constraint, such as ">=0.3"; empty when any version will do. */
  spec: string;
  /** Only an optional extra (or npm optional dependency), so it neither orders nor blocks a release. */
  optional: boolean;
}

/** One repo of the release train, in the order the train lists them: upstream first. */
export interface ReleaseRepo {
  /** Board row key. */
  key: string;
  slug: string | null;
  name: string;
  packages: ReleasePackage[];
  /** Repos on the board this one depends on. */
  needs: ReleaseLink[];
  /** Repos on the board that depend on this one, with the version each asks for. */
  neededBy: ReleaseLink[];
  defaultBranch: string | null;
  /** The commit of the default branch as last fetched, which the train assesses. */
  sha: string | null;
  /** When the clone was last fetched (FETCH_HEAD), or null when it never was. */
  fetchedAt: string | null;
  /** The newest tag reachable from the default branch. */
  tag: string | null;
  /** The commit of the newest reachable tag, when known. */
  tagSha?: string | null;
  tagDate: string | null;
  /** Commits on the default branch since the tag, newest first (capped). */
  commits: { sha: string; subject: string }[];
  commitCount: number;
  /** CI on `sha`; null when GitHub reports none or reports them for a different commit. */
  checks: CheckState;
  /** Why CI is not known for `sha` (the state is then "unknown"), or that it has no checks at all. */
  checksNote?: string;
  /** Open pull requests into the default branch, among those the board shows. */
  openPulls: number;
  state: ReleaseState;
  /**
   * Repo names of a dependency loop through this repo, starting and ending with it, such as
   * ["a", "b", "a"]; empty when it is in none. Its place in the order is then only a guess.
   */
  cycle: string[];
  /** Suggested next tag. */
  nextTag: string;
  mode: ReleaseMode;
  /**
   * The tag filters of the workflows that give the mode, one list of GitHub patterns per workflow,
   * such as [["v*"]]; a tag starts a release when it passes any of them. Empty for `manual`.
   */
  tagFilters: string[][];
  error?: string;
}

/**
 * Where a repo of a release run is (ADR 0021): waiting for its upstream repos, raising its
 * requirements on them, waiting for green CI, pushing its tag, waiting for the release workflow,
 * waiting for the registry, released, or with nothing to release.
 */
export type RunPhase = "waiting" | "bump" | "ready" | "tag" | "workflow" | "registry" | "done" | "nothing";

/** A requirement on an upstream repo of the run that the user raises by hand (ADR 0021). */
export interface RunBump {
  /** Board row key of the upstream repo. */
  upstream: string;
  upstreamName: string;
  ecosystem: ReleasePackage["ecosystem"];
  /** The package of the upstream repo that is asked for. */
  package: string;
  /** The manifest, relative to the clone: pyproject.toml or package.json. */
  file: string;
  /** The version to ask for at least: the upstream's released version, once it is known. */
  version: string | null;
  /** The requirement as origin's default branch has it, as last read; null when it was not found. */
  current: string | null;
  /** The requirement as it should be, or null when no suggestion can be made. */
  suggested: string | null;
  /** The line of the requirement in the clone's own copy of the file, from 1; null when not found. */
  line: number | null;
  /** `todo` once the upstream is released and until the change is on origin or skipped. */
  state: "waiting" | "todo" | "done" | "skipped";
}

/** One repo of a release run. */
export interface RunRepo {
  key: string;
  name: string;
  slug: string;
  /** The clone the run works in. */
  path: string;
  defaultBranch: string | null;
  mode: ReleaseMode;
  /** What it publishes, looked for on the registry once its workflow is done. */
  packages: ReleasePackage[];
  /** The tag planned for it; fixed once pushed. */
  tag: string;
  /** Keys of the repos of the run that it requires. */
  upstream: string[];
  bumps: RunBump[];
  /** Lock files the clone has, to update along with a bump. */
  lockFiles: string[];
  /** The manifest sets its own version, so a bump also sets it to the planned tag's version. */
  staticVersion: boolean;
  phase: RunPhase;
  /** When the phase began. */
  since: string;
  /** Why it stopped: a step failed, or how a tag push ended is not known. Cleared by Retry. */
  problem: { kind: "failed" | "unknown"; message: string } | null;
  /** What it waits for, when it says more than the phase. */
  note: string | null;
  /** A tag push is running. Saved, so a push cut off by a stop is known on the next start. */
  pushing: boolean;
  /** The commit the tag was pushed at. */
  sha: string | null;
  /** The version downstream repos ask for once it is done, or of its current tag when it had nothing to release. */
  version: string | null;
  /** The workflow run of the tag, once one is seen. */
  runUrl: string | null;
}

/** A release run (ADR 0021): repos released in dependency order, one at a time per branch of the graph. */
export interface ReleaseRun {
  id: string;
  /** The action history batch of its entries. */
  batch: { id: string; label: string };
  startedAt: string;
  endedAt: string | null;
  state: "running" | "finished" | "cancelled";
  /** Upstream first. */
  repos: RunRepo[];
}

export const REVIEW_KINDS = ["bug", "secret", "debug", "todo", "other"] as const;

/** Something an AI review of the changes to commit points out. Advice only; it never blocks a commit. */
export interface ReviewFinding {
  file: string;
  /** Line in the file as it is now, or null for the whole file. */
  line: number | null;
  kind: (typeof REVIEW_KINDS)[number];
  message: string;
}

export interface CommitReview {
  findings: ReviewFinding[];
  provider: string;
}

export const FORGOTTEN_KINDS = ["unpushed", "stashes", "stale", "merged"] as const;
export type ForgottenKind = (typeof FORGOTTEN_KINDS)[number];

/** The repo health checks (ADR 0023), in the order they are listed. */
export const HEALTH_CHECKS = [
  "license",
  "readme",
  "ci",
  "deps-bot",
  "python",
  "node",
  "release-workflow",
  "release-age",
  "actions",
  "branch-cleanup",
] as const;
export type HealthCheckId = (typeof HEALTH_CHECKS)[number];

/** How a repo does on one health check; `n/a` when the check does not apply to it. */
export type HealthStatus = "pass" | "warn" | "fail" | "n/a" | "unavailable";

/** The outcome of one health check on one repo. */
export interface HealthResult {
  id: HealthCheckId;
  status: HealthStatus;
  message: string;
  /** Where to see it on GitHub, when the repo is there. */
  url?: string;
  /** The file and line at the assessed commit, when an edit has a known location. */
  location?: { file: string; line?: number };
}

/** The health checks of one repo, read from an identified commit when available. */
export interface RepoHealth {
  /** Board row key. */
  key: string;
  /** The commit read; null when the clone has none. */
  sha: string | null;
  /** Read from HEAD, since the clone has no `origin/<default>`. */
  fromHead: boolean;
  /** The audited ref, such as origin/main, HEAD or a GitHub-only repo's default branch. */
  ref?: string;
  source?: "clone" | "github";
  /** Why the report may differ from the current default branch. */
  stale?: string;
  /** The kinds of project the clone is, recognised from its manifests; empty when none is. */
  ecosystems: EcosystemId[];
  /** One per check that is turned on and applies to the clone, in the order of HEALTH_CHECKS; none when `error` is set. */
  results: HealthResult[];
  /** Why the commit could not be read; it is read again on the next request. */
  error?: string;
}

/** An active ruleset rule GitHub reports for the default branch. */
export interface HealthBranchRule {
  type: string;
  source: string;
  rulesetId: number;
  checks?: string[];
  approvals?: number;
}

/** The branch name and its effective ruleset rules. */
export interface HealthBranchRules {
  branch: string;
  rules: HealthBranchRule[];
}

/** Work in one clone that is easy to forget. */
export interface ForgottenRepo {
  /** Path of the main worktree. */
  path: string;
  name: string;
  slug: string | null;
  /** Local branches with commits on no remote. */
  unpushed: { branch: string; ahead: number; date: string; subject: string; checkedOut: boolean }[];
  stashes: StashEntry[];
  /** Worktrees whose uncommitted changes nobody touched for a while; `changedAt` is the newest change. */
  stale: { path: string; branch: string | null; changedAt: string; files: number }[];
  /** Local branches already merged into the default branch, not checked out anywhere. */
  merged: string[];
}

/** A stash reflog entry. Its name can move as entries are added or removed. */
export interface StashEntry {
  name: string;
  oid: string;
  message: string;
  date: string;
}

export type StashFile = Pick<FileChange, "path" | "kind" | "from">;

/** Live status of a target in the selected stash's clone. */
export interface StashTarget {
  path: string;
  branch: string | null;
  /** Full id of the checked-out commit. */
  head: string | null;
  changed: number;
  untracked: number;
  conflicted: number;
  unavailable?: string;
}

export interface StashPreview {
  stash: StashEntry;
  files: StashFile[];
  targets: StashTarget[];
}

export interface StashDiff {
  patch: string;
  tooLarge: boolean;
}

/** The outcome of an attempted apply, including any files Git left changed even on failure. */
export interface StashApplyResult {
  path: string;
  files: FileChange[];
  error?: string;
  statusError?: string;
}

/** A branch with work in progress that conflicts with another: an open pull request, a worktree, or both. */
export interface CollisionSide {
  /** The commit compared: the worktree's when it is ahead of the pull request, otherwise the pull request's head. */
  sha: string;
  branch: string;
  pull: Pick<PullSummary, "number" | "title" | "url" | "author"> | null;
  /** Paths of the worktrees that have the branch checked out. */
  worktrees: string[];
}

/** Two branches going into the same base branch that would conflict with each other (ADR 0032). */
export interface Collision {
  /** Path of the clone they were compared in. */
  clone: string;
  slug: string | null;
  a: CollisionSide;
  b: CollisionSide;
  /** The files both change in ways that conflict. */
  files: string[];
}

/** One workflow run with all of its jobs, for the run page. */
export interface RunDetail {
  slug: string;
  workflowName: string;
  branch: string | null;
  /** 1 for the first try; a rerun makes a new attempt of the same run. */
  attempt: number;
  run: RunSummary;
  jobs: JobSummary[];
}

/** One line of a job log, marked when it looks like part of the failure. */
export interface LogLine {
  text: string;
  error: boolean;
}

/** A message a job attached to a file, or to the run as a whole. */
export interface Annotation {
  /** failure, warning or notice */
  level: string;
  title: string | null;
  message: string;
  path: string;
  line: number | null;
}

export interface TestFailure {
  name: string;
  /** What went wrong, as far as the output says; may be empty. */
  message: string;
}

/** Test results read from a job log or from a JUnit XML file (ADR 0009). */
export interface TestReport {
  /** The parser or file the numbers come from, for example "pytest" or "junit: results.xml". */
  source: string;
  /** Null when the output does not say. */
  passed: number | null;
  failed: number;
  skipped: number | null;
  failures: TestFailure[];
}

/** What the run page shows for one job beyond its steps. */
/** The log lines one step of a job wrote. */
export interface StepLog {
  /** The step's number in its job. */
  number: number;
  lines: LogLine[];
  /** Earlier lines of the step left out, so a chatty step does not weigh down the page. */
  omitted: number;
}

export interface JobReport {
  job: JobSummary;
  /** The end of the log up to the failure; empty while the job runs or when the log cannot be read. */
  log: LogLine[];
  /** The log cut into steps; only steps that wrote something are present. */
  steps: StepLog[];
  /** Why the log could not be read, for example because GitHub has deleted it. */
  logError: string | null;
  annotations: Annotation[];
  tests: TestReport[];
}

/**
 * How a test fared from one attempt of a run to the next (ADR 0009): failing in the later one only
 * (new), in both (still), failing before and seen passing after (recovered), or not known because
 * one side has no result for it (unknown).
 */
export type TestChangeKind = "new" | "still" | "recovered" | "unknown";

/** A job of one attempt, and the step a comparison points at in it when there is one. */
export interface AttemptJobRef {
  id: number;
  name: string;
  url: string;
  step: { number: number; name: string } | null;
}

/** One test that failed in either of two attempts of a run. */
export interface TestChange {
  kind: TestChangeKind;
  /** The test as its tool printed it. */
  name: string;
  /** The tool the result was read from, for example "pytest". */
  source: string;
  /** The failure message, from the later attempt when the test failed there. */
  message: string;
  /** The job in the later attempt; null when that attempt has no job of that name. */
  job: AttemptJobRef | null;
  /** The job in the earlier attempt; null when that attempt has no job of that name. */
  previousJob: AttemptJobRef | null;
  /** Why the change is unknown; null when it is not. */
  reason: string | null;
}

/** Failed tests of one attempt of a run set against the attempt before it. */
export interface AttemptComparison {
  attempt: number;
  previous: number;
  tests: TestChange[];
}

/** What an AI summary is about: a pull request, a failed run, or one failed step of a job. */
export type SummaryKind = "pull" | "run" | "step";

/** An AI summary of a pull request or of a failed run. */
export interface Summary {
  text: string;
  /** Who wrote it, for example "Claude" or "Ollama llama3.2". */
  provider: string;
  createdAt: string;
}

/** Which AI providers are installed on the machine that runs the server. */
export interface AiStatus {
  claude: boolean;
  codex: boolean;
  copilot: boolean;
  ollama: boolean;
  ollamaModels: string[];
}

/** A folder of clones found in a common place, offered on first run. */
export interface FolderSuggestion {
  path: string;
  /** Git repos directly inside it. */
  repos: number;
}

/** A folder to scan from the settings, with what scanning it found. */
export interface RootStatus {
  path: string;
  /** Git repos directly inside it that are not removed from the board. */
  repos: number;
  /** Why it shows no repos (cannot be read, holds no clones, all removed, is a clone itself), or null. */
  problem: string | null;
}

/** The tools a first run needs, as found on the server's machine. */
export interface SetupTools {
  git: boolean;
  gh: boolean;
  /** `gh` has a token for github.com. */
  ghLoggedIn: boolean;
  ai: AiStatus;
}

/** A phone or other browser that was paired and may use the app from off this machine (ADR 0012). */
export interface Device {
  id: string;
  /** Guessed from the browser when it paired, for example "iPhone, Safari". */
  name: string;
  createdAt: string;
  /** Updated at most every few minutes; null until the device comes back after pairing. */
  lastSeenAt: string | null;
}

/** Who a browser is to the server: on the machine itself, a paired device, or neither. */
export interface Session {
  local: boolean;
  paired: boolean;
  /** The connection is not encrypted (plain HTTP from the network), so the server refuses changes. */
  readOnly: boolean;
  /** Open in terminal choices for the server OS, sent once the browser can see the board. */
  terminals?: Partial<Record<TerminalId, string>>;
}

/** A one-time code a new device trades for its own token. */
export interface Pairing {
  code: string;
  expiresAt: string;
}

/** What the Tailscale CLI on the server's machine reports. */
export interface TailscaleStatus {
  installed: boolean;
  /** Signed in and connected. */
  running: boolean;
  /** Tailscale Serve sends this machine's HTTPS address to redpaw. */
  serving: boolean;
  /** Port 443 of Tailscale Serve is already used for something else. */
  busy: boolean;
  /** The HTTPS address of this machine in the tailnet, or null when it is not connected. */
  url: string | null;
}

/** Everything the remote access dialog shows. */
export interface RemoteStatus {
  /** Devices on the same network may connect. */
  lan: boolean;
  /** Addresses of this machine on the local network. */
  lanUrls: string[];
  tailscale: TailscaleStatus;
  /** Why the port for remote devices could not be opened, if it could not. */
  doorError: string | null;
  devices: Device[];
}

/** One kind of entry in the response cache (cache.db) and how long it is kept. */
export interface CacheKindStats {
  label: string;
  entries: number;
  /** Bytes of the stored values. */
  bytes: number;
  /** Days an entry is kept after it was written, or null when it is kept until replaced. */
  keepDays: number | null;
}

/** Size of the response cache, for the settings. */
export interface CacheStats {
  /** Size of the database file. */
  bytes: number;
  kinds: CacheKindStats[];
}

/** A GitHub rate limit as GitHub last reported it in an answer. */
export interface RateLimitStatus {
  /** GitHub's name of the limit: "core" (REST), "graphql", "search", ... */
  resource: string;
  limit: number;
  remaining: number;
  /** Used by the account in this window, by every app and token, not only this server. */
  used: number;
  /** ISO 8601. */
  resetAt: string;
}

/** Requests of one kind this server sent in the last hour. */
export interface RequestTally {
  resource: string;
  /** What asks, such as `GET /repos/:repo/actions/runs` or `graphql RepoOverview`. */
  kind: string;
  sent: number;
  /** Answered "not modified", which does not count against the limit. */
  free: number;
  /** What they counted against the limit: one per REST answer, the query cost for GraphQL. */
  points: number;
}

/** A request GitHub refused because of a rate limit. */
export interface RateLimitRefusal {
  /** ISO 8601. */
  at: string;
  /** When requests of this limit are sent again, ISO 8601. */
  until: string;
  /** The limit the request counts against. */
  resource: string;
  /** A secondary limit (too many requests at once or per minute), which holds back every request. */
  secondary: boolean;
  kind: string;
  status: number;
  /** GitHub's explanation. */
  message: string;
}

/** How this server uses the GitHub rate limits, for the settings. */
export interface GitHubUsage {
  limits: RateLimitStatus[];
  /** The last hour, most points first. */
  requests: RequestTally[];
  /** Newest first. */
  refusals: RateLimitRefusal[];
}

/** One changed path in a worktree, as listed in the commit dialog. */
export interface FileChange {
  path: string;
  /** Previous path of a rename or copy. */
  from?: string;
  kind: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  /** At least part of the change is already in the index. */
  staged: boolean;
}

/** The result of running the worktree's pre-commit hooks on the selected files. */
export interface PreCommitResult {
  output: string;
  error: string | null;
}

/** A local commit and the branch it was made on, if HEAD was attached. */
export interface CommitCheckout {
  head: string;
  branch: string | null;
}

/** Most commits allowed in one history or commit-info request. */
export const MAX_COMMITS = 500;

/** One commit in the history of a worktree's branch. */
export interface CommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  authorEmail: string;
  /** Author date, ISO 8601. */
  date: string;
  /** Full shas of the parents; two or more for a merge, none for a root commit. */
  parents: string[];
  /** Branches and tags pointing at the commit, as `git log --decorate` names them. */
  refs: string[];
  /** On no remote yet. Always false in a repo without remotes. */
  unpushed: boolean;
  /** Files changed, compared with the first parent. */
  fileCount: number;
  /** Lines added and removed, compared with the first parent; binary files count none. */
  additions: number;
  deletions: number;
}

/** One page of a branch's history, and whether there are older commits. */
export interface CommitLog {
  commits: CommitSummary[];
  more: boolean;
}

/** Position of the next page, checked against the last commit of the previous one. */
export interface CommitPageStart {
  offset: number;
  after: string;
}

/** Branch names of a repo, for the branch picker of the commits tab. */
export interface RepoRefs {
  /** The branch the worktree has checked out; null when HEAD is detached. */
  current: string | null;
  local: string[];
  /** Remote branches as "origin/name". */
  remote: string[];
}

/** A worktree's HEAD counted and compared with the repo's default branch, for the worktrees tab. */
export interface BranchStats {
  /** Commits reachable from HEAD. */
  commits: number;
  /** Subject and committer date of HEAD. */
  last: { subject: string; date: string } | null;
  /** The default branch as compared with: "origin/main", or "main" when origin has no copy; null when none was found. */
  base: string | null;
  /** The default branch's own name, such as "main"; null when none was found. */
  baseBranch: string | null;
  /** Commits on HEAD that are not on `base`. */
  ahead: number;
  /** Commits on `base` that are not on HEAD. */
  behind: number;
}

/** Commits of one repo that matched a search across every repo. */
export interface RepoCommitMatches {
  /** The main worktree of the repo. */
  path: string;
  commits: CommitSummary[];
}

/** One file a commit changed, compared with its first parent. */
export interface CommitFile {
  path: string;
  /** Previous path of a rename. */
  from?: string;
  kind: "modified" | "added" | "deleted" | "renamed";
  /** Lines added; null for a binary file. */
  additions: number | null;
  /** Lines removed; null for a binary file. */
  deletions: number | null;
}

/** One commit in full: the whole message, author and committer, and the files it changed. */
export interface CommitDetail extends Omit<CommitSummary, "unpushed" | "fileCount" | "additions" | "deletions"> {
  /** The message after the subject line, trimmed. */
  body: string;
  committer: string;
  committerEmail: string;
  /** Commit date, ISO 8601. */
  committedAt: string;
  files: CommitFile[];
}

/** A pull request a pushed commit belongs to. */
export interface CommitPull {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
}

/** What GitHub knows about a pushed commit. */
export interface CommitRemote {
  checks: CheckState;
  /**
   * The merged pull request that brought the commit to the default branch; for a commit not on
   * the default branch, also the open ones that contain it. Newest first.
   */
  pulls: CommitPull[];
}

/** A clone, worktree, or idle default branch selected in a bulk sync preview. */
export interface BulkSyncTarget {
  kind: "clone" | "worktree" | "default";
  clone: string;
  path: string;
  branch: string | null;
  /** Opaque confirmation of the remote configuration and, for a pull, the compared refs. */
  refs: string | null;
}

/** Local state shown before confirming a bulk sync. */
export interface BulkSyncPreview {
  target: BulkSyncTarget;
  name: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  fetchedAt: string | null;
  stale: boolean;
  skip: string | null;
}

/** Outcome of one clone, worktree, or branch in a bulk action. */
export interface BulkResult {
  path: string;
  name: string;
  ok: boolean;
  message: string;
  /** Clone that owns a selected sync target. */
  clone?: string;
  /** A selected sync target refused before the Git write. */
  skipped?: boolean;
  /** Not done but queued to retry after a GitHub rate limit (ADR 0028): when, ISO 8601. */
  queuedAt?: string;
}

/**
 * One line of the answer to a bulk action, which is streamed as JSON lines: first how many
 * outcomes to expect, then each outcome as soon as it is known.
 */
export type BulkEvent = { total: number } | { result: BulkResult };

/** Maximum number of GitHub branch deletions per request. */
export const REMOTE_PRUNE_BATCH_LIMIT = 1000;

/** The GitHub branch and exact tip selected for pruning. */
export interface RemotePruneRequest {
  branch: string;
  sha: string;
}

/** A GitHub branch with a merged pull request for its current tip. */
export interface RemotePruneCandidate extends RemotePruneRequest {
  /** The branch the pull request merged into. */
  base: string;
  pull: number;
}

/**
 * A local branch whose work has landed, with the worktree it is checked out in, offered for
 * removal (ADR 0018). The main clone's branch and the default branch are never offered.
 */
export interface PruneCandidate {
  /** Main path of the clone. */
  clone: string;
  /** Name of the clone's repo, for showing. */
  repo: string;
  branch: string;
  /** Full sha of the branch tip that was checked. A prune is refused when the branch has moved. */
  sha: string;
  /** Linked worktree the branch is checked out in, or null. */
  worktree: string | null;
  /** The default branch on origin it landed in. */
  base: string;
  /** The merged pull request it was the head of, or null when its tip is in the default branch itself. */
  pull: number | null;
  /** Committer date of the branch tip. */
  date: string;
  /** Changed, untracked and conflicted files in its worktree. A worktree with any is not removed. */
  changes: number;
  /** Why it may still be in use, or null. Such a branch is listed but starts unchecked. */
  doubt: string | null;
}

/** What the prune dialog lists, with what could not be checked (a GitHub error). */
export interface PruneList {
  candidates: PruneCandidate[];
  warnings: string[];
}

/** One branch to prune, as the dialog saw it. */
export interface PruneRequest {
  clone: string;
  branch: string;
  sha: string;
}

export type RunAction = "rerun" | "rerun-failed" | "cancel";

/** The writes the issue browsers can make to many issues at once (ADR 0024). */
export const BULK_ISSUE_ACTIONS = ["comment", "close", "reopen", "labels", "assignees"] as const;

export type BulkIssueAction = (typeof BULK_ISSUE_ACTIONS)[number];

/** Most issues one bulk write may change. */
export const BULK_ISSUE_LIMIT = 100;

/** How one issue of a bulk write went: null when it was changed, else why not. */
export interface BulkIssueResult {
  slug: string;
  number: number;
  error: string | null;
}

/** Labels and people that can be put on a new issue. */
export interface IssueOptions {
  labels: { name: string; color: string }[];
  assignees: string[];
}

export interface NewIssue {
  slug: string;
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
}

/** What a new pull request from a worktree's branch would be, for the create dialog. */
export interface PullPlan {
  /** The clone's repo on GitHub. */
  slug: string;
  /** Repos the pull request can go to: the clone's own, and the parent of a fork. */
  targets: string[];
  target: string;
  /** The worktree's branch, read from git. */
  head: string;
  /** The branch's name on origin: the name of its upstream, or `head` when it has none yet. */
  remoteBranch: string;
  /** Branches of the target to merge into, and the chosen one. */
  baseBranches: string[];
  base: string;
  /**
   * Commit where the branch left the base, from the local copy of the base branch; null when the
   * clone has no copy of it, and then nothing is listed.
   */
  mergeBase: string | null;
  /** The worktree's HEAD, full sha. */
  headSha: string;
  commits: CommitSummary[];
  /** More commits than listed. */
  moreCommits: boolean;
  files: CommitFile[];
  /** The repo's pull request template, from the worktree's HEAD. */
  template: string | null;
  /** The branch must be pushed first: it has no upstream or commits the upstream lacks. */
  needsPush: boolean;
  /** Commits on the base branch that the branch does not have. */
  behind: number;
  /** Files with changes not committed, which will not be part of it. */
  uncommitted: number;
  /** An open pull request for this branch, if there is one. */
  existing: { number: number; url: string } | null;
  /** The issue the branch is linked to on GitHub, for "Closes #N"; only when the target is the clone's repo. */
  closes: number | null;
  /** How it could be stacked on the open pull request whose branch is `base` (ADR 0036); null when there is none. */
  stackPlan: StackPlan | null;
}

export interface NewPull {
  path: string;
  /** The local branch that the composer was opened for, when it was pinned to one. */
  expectedBranch?: string;
  target: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  reviewers: string[];
  labels: string[];
  assignees: string[];
  /** Also stack it on these pull requests, the ones the dialog showed, bottom first. */
  stackOn?: number[];
}

export interface CreatedPull {
  slug: string;
  number: number;
  url: string;
  /** Steps after creating it that failed, such as a reviewer GitHub refused. */
  warnings: string[];
  /** True when the branch already had this open pull request, so none was opened. */
  existing?: boolean;
}

/** One worktree of "commit in several repos", as sent to `POST /api/git/commit-many`. */
export interface MultiCommitItem {
  path: string;
  files: string[];
  message: string;
  push: boolean;
  /** The pull request to open after the push, or null for none. */
  pull: NewPull | null;
  /**
   * On a retry, the commit an earlier attempt made here. HEAD must still be that commit, and
   * nothing is committed again; null commits the files.
   */
  commit: string | null;
}

/** What happened in one worktree of "commit in several repos", streamed as soon as it is known. */
export interface MultiCommitOutcome {
  path: string;
  /** The commit made, or found again on a retry; null when the commit step failed. */
  commit: string | null;
  /** Whether origin has the commit: pushed now, or found pushed already. */
  pushed: boolean;
  /** The pull request opened, or the open one the branch already had. */
  pull: CreatedPull | null;
  /** The step that failed and why; the steps after it did not run. */
  failed: { step: "commit" | "push" | "pull"; error: string } | null;
}

export interface PullComment {
  author: string | null;
  body: string;
  createdAt: string;
  url: string;
}

export interface PullReview extends PullComment {
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
}

export type PullReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/** The signed-in viewer's unsent GitHub review. */
export interface PendingPullReview {
  id: string;
  head: string | null;
  body: string;
  commentCount: number;
  /** Identifies the summary and pending comments as last read from GitHub. */
  revision: string;
}

/** A review conversation attached to a line of a file. */
export interface PullThread {
  id: string;
  path: string;
  /** Line in the current diff, or null when the code it was written on has changed since. */
  line: number | null;
  /** LEFT is the old version of the file, RIGHT the new one. */
  side: "LEFT" | "RIGHT";
  isResolved: boolean;
  pending: boolean;
  canReply: boolean;
  canResolve: boolean;
  canReopen: boolean;
  omittedReplies: number;
  comments: (PullComment & { pending: boolean })[];
}

/** A changed line from the full PR diff shown to the viewer. */
export interface PullReviewLine {
  path: string;
  patchId: string;
  side: PullThread["side"];
  line: number;
}

export interface PullFile {
  path: string;
  from?: string;
  /** added, removed, modified, renamed, ... */
  status: string;
  additions: number;
  deletions: number;
  /** Unified diff hunks; null for binary files and diffs too large for GitHub to return. */
  patch: string | null;
  /** Identifies the complete patch when it supports inline review. */
  reviewPatchId?: string;
  /** Link to this file in the pull request on GitHub. */
  url: string;
  /**
   * Whether the viewer marked the file viewed on GitHub. DISMISSED: it was, but it changed since,
   * so GitHub took the mark back.
   */
  viewed: "VIEWED" | "UNVIEWED" | "DISMISSED";
}

/** Someone asked to review a pull request, or who has: a requested review is "REQUESTED". */
export interface PullReviewer {
  /** A login, or a team's name. */
  name: string;
  team: boolean;
  state: "REQUESTED" | Exclude<PullReview["state"], "PENDING">;
}

export type MergeMethod = "merge" | "squash" | "rebase";

/** One check on a pull request, in the same vocabulary as a workflow run. */
export interface PullCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

/** A commit of a pull request, as its Commits list shows it. */
export interface PullCommit {
  sha: string;
  /** First line of the message. */
  subject: string;
  /** GitHub login of the first author, else their git name. */
  author: string | null;
  /** Committed date, ISO 8601. */
  date: string;
  /** The commit's page within the pull request on GitHub. */
  url: string;
  checks: CheckState;
}

/** A force push to a pull request's branch, which replaced its commits. */
export interface PullForcePush {
  /** When, ISO 8601. */
  at: string;
  by: string | null;
  /** The head before and after; null for a commit GitHub no longer has. */
  before: string | null;
  after: string | null;
}

/** The files changed in one commit of a pull request, or between two of its commits. */
export interface PullChanges {
  /** The commit the diff starts from: the first parent of a single commit; null for a root commit. */
  base: string | null;
  head: string;
  files: PullFile[];
  /** GitHub sent as many files as it sends at most, so there may be more. */
  truncated: boolean;
}

/** A pull request as a stack lists it. */
export interface StackedPull {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
}

/** A GitHub stack: pull requests that each go into the branch of the one below. */
export interface PullStack {
  /** Its number in the repo, which is not a pull request's. */
  number: number;
  /** The branch the bottom one goes into. */
  base: string;
  /** Bottom first, those already merged included. */
  pulls: StackedPull[];
}

/** What stacking a pull request on the one whose branch it goes into would do (ADR 0036). */
export interface StackPlan {
  /** Everything that would be below it, bottom first. */
  under: StackedPull[];
  /** The branch the bottom one goes into. */
  base: string;
  /** The stack it would join on top; null when a new one would be made. */
  joins: number | null;
  /** Those of `under` in no stack yet, which would go in with it, bottom first. */
  added: number[];
  /** Why GitHub cannot stack it, or null when it can. */
  blocked: string | null;
}

/** Everything the pull request page shows. */
export interface PullDetail {
  slug: string;
  number: number;
  title: string;
  url: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: string | null;
  viewerIsAuthor: boolean;
  /** What the viewer may do; anything GitHub did not plainly allow is false. */
  can: {
    /** Change the title and the description, and mark it a draft or ready for review. */
    edit: boolean;
    close: boolean;
    reopen: boolean;
    /** Delete its branch: it still exists, the pull request is merged or closed, and GitHub allows it. */
    deleteBranch: boolean;
    /** Push to the repo's branches, which deleting the branch after a merge needs. */
    push: boolean;
    /** Set labels, assignees and requested reviewers. */
    triage: boolean;
  };
  headRef: string;
  baseRef: string;
  /** The head branch is in a fork, so a merge from redpaw never deletes it. */
  crossRepository: boolean;
  /** The GitHub stack it is in; its base branch is then not changed here (ADR 0035). */
  stack: PullStack | null;
  /** Open pull requests whose branch it goes into, when it could be stacked on them (ADR 0036). */
  stackableOn: { number: number; title: string }[];
  /** GitHub deletes the head branch itself once the pull request is merged. */
  deleteBranchOnMerge: boolean;
  /** Full commit id of the head; merging is refused if it has moved since the page loaded. */
  headSha: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  reviewDecision: ReviewDecision;
  checks: CheckState;
  checkRuns: PullCheck[];
  /** Total checks reported by GitHub, including checks outside the first page. */
  checkCount?: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  comments: PullComment[];
  reviews: PullReview[];
  pendingReview: PendingPullReview | null;
  threads: PullThread[];
  /** The newest commits, oldest first; capped, commitCount is the true total. */
  commits: PullCommit[];
  commitCount: number;
  /** The head commit at the viewer's last submitted review, or null when they have not reviewed it. */
  reviewedSha: string | null;
  /** The latest times its branch was force-pushed, oldest first. */
  forcePushes: PullForcePush[];
  /** Capped; changedFiles is the true total. */
  files: PullFile[];
  /** Merge methods the repo allows, the default one first. */
  mergeMethods: MergeMethod[];
  autoMergeAllowed: boolean;
  /** Auto-merge as it is turned on, or null when it is off. */
  autoMerge: { method: MergeMethod; by: string | null } | null;
  labels: { name: string; color: string }[];
  assignees: string[];
  reviewers: PullReviewer[];
  /** Issues that merging it closes. */
  closingIssues: IssueLink[];
}

/**
 * What an AI summary of a pull request is made from: its head commit and its base branch, as
 * another base is another diff.
 */
export function pullSubject(pull: Pick<PullDetail, "headSha" | "baseRef">): string {
  return `${pull.headSha}:${pull.baseRef}`;
}

/** The files a pull request conflicts on with its base, as worked out on this machine. */
export interface PullConflicts {
  files: string[];
  /**
   * True when they come from a worktree that is mid-merge, so they hold conflict markers; false
   * when they come from a merge done in memory, which leaves the files as they are.
   */
  inProgress: boolean;
}

/** The bots whose pull requests the Dependency updates tab lists (ADR 0022). */
export const DEP_BOTS = ["renovate", "dependabot"] as const;
export type DepBot = (typeof DEP_BOTS)[number];

/** An open pull request of a dependency bot, as the Dependency updates tab lists it. */
export interface DepPull {
  slug: string;
  number: number;
  title: string;
  url: string;
  bot: DepBot;
  /** Full commit id of the head; a batch merge is refused for a pull request that moved since. */
  headSha: string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  checks: CheckState;
  /** Address of the first failing check, to open its run. */
  failedCheckUrl: string | null;
  /** The merge method used for it: the repo's default when allowed, else the first allowed; null when none is. */
  mergeMethod: MergeMethod | null;
  /** The repo allows auto-merge. */
  autoMergeAllowed: boolean;
  /** Auto-merge is already on for it. */
  autoMerge: boolean;
  updatedAt: string;
}

/** Bot pull requests that make the same update (package and target version) in different repos. */
export interface DepGroup {
  /** The package, or the whole title when it names none (a grouped update, lock file maintenance). */
  name: string;
  /** The version it updates to, without a leading "v"; null when the title names none. */
  to: string | null;
  pulls: DepPull[];
}

/** The Dependency updates tab: its groups, largest first, and how many matches did not fit. */
export interface DepUpdates {
  groups: DepGroup[];
  /** Pull requests GitHub found beyond the 100 per search that are read. */
  leftOut: number;
}

/** A pull request a batch is asked to act on, with the head it was shown at. */
export interface DepTarget {
  slug: string;
  number: number;
  headSha: string;
}

/** Pull requests one merge batch may act on; more go in further requests. */
export const MERGE_BATCH_LIMIT = 100;

/** How a pull request picked for a batch merge (ADR 0033) stands, read as its confirmation opens. */
export interface MergePreview extends DepTarget {
  title: string;
  open: boolean;
  isDraft: boolean;
  mergeable: Mergeable;
  /** GitHub's `mergeStateStatus`, such as CLEAN, BLOCKED or BEHIND; UNKNOWN while it works it out. */
  mergeState: string;
  /** EXPECTED for a head with no checks yet that may still get them. */
  checks: CheckState;
  changesRequested: boolean;
  baseRef: string;
  /** Its branch when that is in the repo itself; null for one from a fork. */
  ownHeadRef: string | null;
  /** The method it would be merged with; null when the repo allows none. */
  mergeMethod: MergeMethod | null;
  /** Opened by Renovate or Dependabot, so it is approved before it is merged. */
  bot: boolean;
  /** Whether the viewer already approved it. */
  approved: boolean;
}

/** An issue or pull request named on an issue page: a linked pull request or a reference. */
export interface IssueLink {
  kind: "issue" | "pull";
  /** Its repo, as owner/name. */
  slug: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
}

/** Why an issue was closed: done or not planned. */
export type CloseReason = "completed" | "not_planned";

/** One entry of an issue's timeline: a comment, or a one-line event. */
export type IssueEvent = { actor: string | null; createdAt: string } & (
  | { kind: "comment"; body: string; url: string }
  | { kind: "closed"; reason: string | null; closer: IssueLink | null }
  | { kind: "reopened" }
  | { kind: "labeled" | "unlabeled"; label: { name: string; color: string } }
  | { kind: "assigned" | "unassigned"; assignee: string }
  | { kind: "referenced"; source: IssueLink; willClose: boolean }
);

/** Everything the issue page shows. */
export interface IssueDetail {
  slug: string;
  number: number;
  title: string;
  url: string;
  body: string;
  state: "OPEN" | "CLOSED";
  /** COMPLETED, NOT_PLANNED, DUPLICATE or REOPENED, as GitHub says it. */
  stateReason: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  labels: { name: string; color: string }[];
  assignees: string[];
  /** The first and the newest items of the timeline, oldest first. */
  timeline: IssueEvent[];
  /** Items between the first and the newest ones, not read: how many, and after which entry. */
  timelineGap: { after: number; count: number } | null;
  /** How many comments the issue has, including any in the timeline gap. */
  commentCount: number;
  /** Pull requests that close or closed it. */
  linkedPulls: IssueLink[];
  /** Branches linked to it under Development on GitHub, by name. */
  linkedBranches: string[];
  /** What the viewer may do, as GitHub reports it. */
  can: { comment: boolean; edit: boolean; close: boolean; reopen: boolean; label: boolean; assign: boolean };
}

/** The answer to starting work on an issue (ADR 0017). */
export interface StartedWork {
  /** The worktree the new branch is checked out in. */
  path: string;
  branch: string;
  /** Steps after the branch was made that did not work: linking it on GitHub, opening the editor. */
  warnings: string[];
}

/** The answer for an issue number: the issue, or word that the number is a pull request. */
export type IssueLookup = { issue: IssueDetail } | { pullRequest: true };

/** The last successful read of one repo and the outcome of its latest attempt. */
export interface RepoRead {
  at: string | null;
  cached?: boolean;
  error?: string;
  /** Latest focused refresh for the repo's GitHub searches. */
  searchRefresh?: string;
}

/** What the viewer said about an item of the Next up queue (ADR 0032). */
export interface QueueMark {
  /** The state of the item it was said about; a done item comes back once that changes. */
  version: string;
  /** When a snoozed item comes back, ISO 8601; null for a done one. */
  until: string | null;
}

/** Everything the board shows, pushed to the browser whenever a part changes. */
export interface Snapshot {
  /** Login of the authenticated GitHub user, or null before the first fetch. */
  viewer: string | null;
  local: LocalRepo[];
  /** Keyed by lower-cased slug. */
  remote: Record<string, RemoteRepo>;
  pins: PinState[];
  /**
   * Open issues and pull requests of the repos on the board that are assigned to the viewer, wait
   * for their review or mention them, newest first. Read with the GitHub overview.
   */
  inbox: InboxItem[];
  /** Matches the inbox searches found past the newest they read, so `inbox` is missing some. */
  inboxLeftOut: number;
  /** Set when the last inbox search failed; `inbox` is then from an earlier one. */
  inboxError: string | null;
  /** Inbox items the viewer has seen, by url: the item's `updatedAt` when it was seen. */
  inboxSeen: Record<string, string>;
  /** Queue items marked done or snoozed, by their id (see nextUp.ts). */
  queueMarks?: Record<string, QueueMark>;
  /** Unread issue notifications in board repos. Absent until the first successful read. */
  issueNotifications?: IssueNotificationFeed;
  /** Set when issue notifications could not be refreshed. */
  issueNotificationsError?: string | null;
  /** Set when GitHub cannot be reached at all (for example gh is not logged in). */
  githubError: string | null;
  localAt: string | null;
  remoteAt: string | null;
  pinsAt: string | null;
  /** Latest successful read of every worktree in each clone, by main path. */
  localReads?: Record<string, RepoRead>;
  /** GitHub overview reads by lower-cased slug. */
  remoteReads?: Record<string, RepoRead>;
  /** A read in progress: all repos, a list of clone paths or slugs, or idle. */
  localReading?: true | string[] | null;
  remoteReading?: true | string[] | null;
  /** The release run (ADR 0021), active or finished and not dismissed yet. */
  releaseRun?: ReleaseRun | null;
  /** Pull requests set to merge when their checks pass (ADR 0025), and those that finished in the last hour. */
  greenMerges?: GreenMerge[];
  /** Rate-limited GitHub writes waiting to be sent again (ADR 0028), and those that ended in the last day. */
  retries?: RetryItem[];
  /** GitHub rate limits that were used up, as last set; each holds back requests until its `until`. */
  rateLimits?: RateLimitPause[];
}

/** A GitHub rate limit used up: the requests that count against it wait until `until` (ADR 0028). */
export interface RateLimitPause {
  /** GitHub's name of the limit, such as "core" or "graphql"; "all" for a secondary limit. */
  resource: string;
  /** "GitHub secondary rate limit reached". */
  reached: string;
  /** ISO 8601. */
  until: string;
}

/** A GitHub write the retry queue (ADR 0028) sends again once a rate limit resets. */
export type RetryAction = "merge" | "update-branch" | "auto-merge";

/**
 * Where the write was asked for, which decides how it is sent again: the PR page, the Dependency
 * updates tab (ADR 0022), a batch picked from the pull request list (ADR 0033), or merge when green
 * (ADR 0025).
 */
export type RetrySource = "pull" | "deps" | "picked" | "merge-when-green";

/** The note of a queued write that ended because the user did the same write by hand. */
export const DONE_BY_HAND = "Done by hand";

/**
 * A rate-limited write in the retry queue. `waiting` and `running` while queued; the other states
 * for a day after it ended, so pages can say what happened, also one opened later.
 */
export interface RetryItem {
  id: string;
  slug: string;
  number: number;
  action: RetryAction;
  source: RetrySource;
  /** The head the user saw; a push past it drops the item. */
  headSha: string;
  /** The merge method asked for; null for the repo's own (a dependency batch) or none. */
  method: MergeMethod | null;
  /** Delete the branch once merged. */
  deleteBranch: boolean;
  /** The base branch an update-branch was confirmed against. */
  baseRef: string | null;
  /** The paired device that asked; null for this machine. */
  device: string | null;
  batchId: string | null;
  batchLabel: string | null;
  state: "waiting" | "running" | "done" | "not-needed" | "dropped" | "expired" | "cancelled";
  /** Why it waits, or how it ended. */
  note: string;
  /** Rate-limited tries so far, the first request included. */
  attempts: number;
  /** When the next try is due, ISO 8601. */
  nextAt: string;
  /** When it was queued, ISO 8601. */
  createdAt: string;
  /** When it ended, ISO 8601; null while queued. */
  endedAt: string | null;
}

/** "merge #42 (squash)", "the branch update of #42": what a queued write is, inside a sentence. */
export function describeRetry(item: Pick<RetryItem, "action" | "number" | "method">): string {
  const words: Record<RetryAction, string> = {
    merge: `merge #${item.number}${item.method ? ` (${item.method})` : ""}`,
    "update-branch": `the branch update of #${item.number}`,
    "auto-merge": `auto-merge for #${item.number}`,
  };
  return words[item.action];
}

/**
 * A pull request redpaw merges once its checks pass (ADR 0025). `waiting` while it is set; `merged`
 * or `stopped` for a while after, so open pages can say what happened.
 */
export interface GreenMerge {
  slug: string;
  number: number;
  title: string;
  /** The head it was set at; a push past it stops it. */
  headSha: string;
  /** The base branch it was set at; another base stops it. Missing on one kept from before redpaw noted it. */
  baseRef?: string;
  method: MergeMethod;
  state: "waiting" | "merged" | "stopped";
  /** What a waiting one waits for, or why it stopped or how it merged; null before the first check. */
  note: string | null;
  /** GitHub took redpaw's merge of it but had not made it yet (ADR 0034). */
  accepted?: boolean;
  /** When it was set, ISO 8601. */
  since: string;
  /** When it merged or stopped, ISO 8601; null while waiting. */
  endedAt: string | null;
}
