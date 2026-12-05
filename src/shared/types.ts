/** Types shared by the server and the web app. */

/** Product name; also set in package.json and index.html. */
export const APP_NAME = "redpaw";

/**
 * Apps the "open in" buttons can launch. A fixed list on purpose: the API never runs a command
 * that comes from a request or from the config file.
 */
export const EDITORS = { vscode: "VS Code", cursor: "Cursor", zed: "Zed", pycharm: "PyCharm" } as const;
export const TERMINALS = { terminal: "Terminal", iterm: "iTerm", ghostty: "Ghostty", warp: "Warp" } as const;
export type EditorId = keyof typeof EDITORS;
export type TerminalId = keyof typeof TERMINALS;

/** Where AI summaries come from (ADR 0011). Off by default: a summary sends code to the provider. */
export const AI_PROVIDERS = { none: "Off", claude: "Claude", ollama: "Ollama" } as const;
export type AiProviderId = keyof typeof AI_PROVIDERS;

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

/** A local clone together with all of its worktrees. */
export interface LocalRepo {
  /** Path of the main worktree. */
  path: string;
  name: string;
  origin: string | null;
  /** "owner/name" when origin points at github.com, otherwise null. */
  slug: string | null;
  worktrees: WorktreeState[];
  lastCommit: { subject: string; date: string } | null;
  error?: string;
}

export type CheckState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;
export type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;

export interface PullSummary {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  author: string | null;
  headRef: string;
  reviewDecision: ReviewDecision;
  checks: CheckState;
  /** Logins of users whose review is requested (team requests are not expanded). */
  reviewRequested: string[];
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

/** What GitHub knows about a repo. */
export interface RemoteRepo {
  slug: string;
  url: string;
  isPrivate: boolean;
  isArchived: boolean;
  defaultBranch: string | null;
  defaultBranchChecks: CheckState;
  /** Most recently updated open PRs (capped); pullCount is the true total. */
  pulls: PullSummary[];
  pullCount: number;
  /** Most recently updated open issues (capped); issueCount is the true total. */
  issues: IssueSummary[];
  issueCount: number;
  error?: string;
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
}

export interface JobSummary {
  id: number;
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
export interface Config {
  /** Folders whose direct children are scanned for git repos. */
  roots: string[];
  /** Individually added repo paths. */
  repos: string[];
  /** "owner/name" repos tracked without a local clone. */
  remoteOnly: string[];
  /** Hidden repos, by slug or (for local-only repos) by path. */
  hidden: string[];
  pins: Pin[];
  /** App opened by "open in editor". */
  editor: EditorId;
  /** App opened by "open in terminal". */
  terminal: TerminalId;
  /** Provider of AI summaries. */
  ai: AiProviderId;
  /** Model Ollama runs, as `ollama list` names it; empty until one is chosen. */
  ollamaModel: string;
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
export interface JobReport {
  job: JobSummary;
  /** The end of the log up to the failure; empty while the job runs or when the log cannot be read. */
  log: LogLine[];
  /** Why the log could not be read, for example because GitHub has deleted it. */
  logError: string | null;
  annotations: Annotation[];
  tests: TestReport[];
}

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
  ollama: boolean;
  ollamaModels: string[];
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

/** One changed path in a worktree, as listed in the commit dialog. */
export interface FileChange {
  path: string;
  /** Previous path of a rename or copy. */
  from?: string;
  kind: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  /** At least part of the change is already in the index. */
  staged: boolean;
}

/** Outcome of one repo or worktree in a "fetch all" or "pull all". */
export interface BulkResult {
  path: string;
  name: string;
  ok: boolean;
  message: string;
}

export type RunAction = "rerun" | "rerun-failed" | "cancel";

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

export interface PullComment {
  author: string | null;
  body: string;
  createdAt: string;
  url: string;
}

export interface PullReview extends PullComment {
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
}

/** A review conversation attached to a line of a file. */
export interface PullThread {
  path: string;
  /** Line in the current diff, or null when the code it was written on has changed since. */
  line: number | null;
  /** LEFT is the old version of the file, RIGHT the new one. */
  side: "LEFT" | "RIGHT";
  isResolved: boolean;
  comments: PullComment[];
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
  /** Link to this file in the pull request on GitHub, where line comments are written. */
  url: string;
}

export type MergeMethod = "merge" | "squash" | "rebase";

/** One check on a pull request, in the same vocabulary as a workflow run. */
export interface PullCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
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
  headRef: string;
  baseRef: string;
  /** Full commit id of the head; merging is refused if it has moved since the page loaded. */
  headSha: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  reviewDecision: ReviewDecision;
  checks: CheckState;
  checkRuns: PullCheck[];
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  comments: PullComment[];
  reviews: PullReview[];
  threads: PullThread[];
  /** Capped; changedFiles is the true total. */
  files: PullFile[];
  /** Merge methods the repo allows, the default one first. */
  mergeMethods: MergeMethod[];
}

/** Everything the board shows, pushed to the browser whenever a part changes. */
export interface Snapshot {
  /** Login of the authenticated GitHub user, or null before the first fetch. */
  viewer: string | null;
  local: LocalRepo[];
  /** Keyed by lower-cased slug. */
  remote: Record<string, RemoteRepo>;
  pins: PinState[];
  /** Set when GitHub cannot be reached at all (for example gh is not logged in). */
  githubError: string | null;
  localAt: string | null;
  remoteAt: string | null;
  pinsAt: string | null;
}
