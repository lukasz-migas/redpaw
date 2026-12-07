/** The tab bar of the board and the list behind each "needs you" tab. */

import { CircleCheck, CircleDot, CircleX, GitCommit, GitPullRequest, type LucideIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { Attention, RepoRow } from "../../shared/board.ts";
import { hasLocalWork } from "../../shared/board.ts";
import {
  type FoundIssue,
  ISSUE_PAGE_SIZE,
  type IssueFilters,
  LOGIN_FILTER,
  SCOPE_QUALIFIER,
  type ShortcutAction,
} from "../../shared/types.ts";
import { ago, useConfig, useIssueSearch } from "../api.ts";
import {
  issueHref,
  issuesHref,
  navigate,
  pullHref,
  repoHref,
  TABS,
  type Tab,
  tabHref,
  useIssuesRepo,
} from "../route.ts";
import { FilterBox } from "./FilterBox.tsx";
import { ErrorText, SELECT } from "./form.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { CheckIcon, ChecksLink, WorkChips } from "./status.tsx";

const TAB_LABEL: Record<Tab, string> = {
  attention: "Needs attention",
  local: "Uncommitted or unpushed",
  reviews: "Reviews",
  issues: "Issues",
  repos: "Repositories",
  pins: "Pinned workflows",
  activity: "My activity",
  releases: "Release train",
};

/** The shortcut that opens each board tab. */
export const TAB_SHORTCUT = {
  attention: "goAttention",
  local: "goLocal",
  reviews: "goReviews",
  issues: "goIssues",
  repos: "goRepos",
  pins: "goPins",
  activity: "goActivity",
  releases: "goReleases",
} as const satisfies Record<Tab, ShortcutAction>;

/** Tabs whose count is how many there are rather than how many want something. */
const TOTAL_TABS = new Set<Tab>(["repos", "pins"]);

/** Links styled as tabs, each with the number of entries behind it when there is one. */
export function TabBar({ tab, counts }: { tab: Tab; counts: Partial<Record<Tab, number>> }) {
  const shortcuts = useConfig()?.shortcuts;
  const nav = useRef<HTMLElement>(null);
  // on narrow screens the bar scrolls sideways; keep the current tab in sight, also when coming back
  // to the board from another page
  // biome-ignore lint/correctness/useExhaustiveDependencies: tab moves the aria-current link read here
  useLayoutEffect(() => {
    const bar = nav.current;
    const current = bar?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!bar || !current) return;
    const left = current.getBoundingClientRect().left - bar.getBoundingClientRect().left + bar.scrollLeft;
    if (left < bar.scrollLeft || left + current.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = left - (bar.clientWidth - current.offsetWidth) / 2;
    }
  }, [tab]);
  return (
    <nav ref={nav} aria-label="Board" className="-mx-4 overflow-x-auto px-4">
      <ul className="flex min-w-max gap-1 border-b">
        {TABS.map((name) => (
          <li key={name}>
            <a
              href={tabHref(name)}
              aria-current={name === tab ? "page" : undefined}
              className={cn(
                "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm whitespace-nowrap outline-none focus-visible:bg-muted/50",
                name === tab
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {TAB_LABEL[name]}
              {counts[name] !== undefined && (
                // every count is a pill; one that asks for something (not a plain total) stands out
                <span
                  className={cn(
                    "rounded-full bg-muted px-1.5 text-xs tabular-nums",
                    (counts[name] ?? 0) > 0 && !TOTAL_TABS.has(name) ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {counts[name]}
                </span>
              )}
              <ShortcutKey combo={shortcuts?.[TAB_SHORTCUT[name]][0]} does="open this tab" />
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function List({ icon: Icon, title, children }: { icon?: LucideIcon; title?: string; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card">
      {title && (
        <h3 className="flex items-center gap-1.5 border-b bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
          {Icon && <Icon className="size-3.5" />}
          {title}
        </h3>
      )}
      <ul className="divide-y">{children}</ul>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{children}</p>;
}

/**
 * A list entry that leads to GitHub in a new tab, or to a page of this app in the same one.
 * `github` is its page there, for the "open on GitHub" shortcut.
 */
function Item({ href, github, children }: { href: string; github: string | undefined; children: ReactNode }) {
  const external = !href.startsWith("#");
  return (
    <li>
      <a
        href={href}
        data-row={github ?? ""}
        className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted/50"
        {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
      >
        {children}
      </a>
    </li>
  );
}

/** Title over a muted second line, taking the free width of a row. */
function Lines({ title, detail }: { title: ReactNode; detail: ReactNode }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate">{title}</span>
      <span className="block truncate text-xs text-muted-foreground">{detail}</span>
    </span>
  );
}

function pullLink(row: RepoRow, number: number, fallback: string): string {
  return row.remote ? pullHref(row.remote.slug, number) : fallback;
}

/** Failing default branches and the viewer's own pull requests that want something. */
export function AttentionTab({ attention, now }: { attention: Attention; now: number }) {
  if (attention.failingCi.length + attention.myPulls.length === 0) {
    return <Empty>Nothing needs you right now</Empty>;
  }
  return (
    <div className="space-y-4">
      {attention.failingCi.length > 0 && (
        <List icon={CircleX} title="Failing on default branch">
          {attention.failingCi.map((row) => (
            <Item key={row.key} href={repoHref(row.key)} github={row.remote?.url}>
              <ChecksLink repoKey={row.key} state={row.remote?.defaultBranchChecks ?? null} />
              <Lines title={`${row.owner}/${row.name}`} detail={row.remote?.defaultBranch} />
            </Item>
          ))}
        </List>
      )}
      {attention.myPulls.length > 0 && (
        <List icon={GitPullRequest} title="Your pull requests">
          {attention.myPulls.map(({ row, pull, reason }) => (
            <Item key={pull.url} href={pullLink(row, pull.number, pull.url)} github={pull.url}>
              <CheckIcon state={pull.checks} />
              <Lines
                title={pull.title}
                detail={`${row.owner}/${row.name} #${pull.number}, updated ${ago(pull.updatedAt, now)} ago`}
              />
              <Badge variant={reason === "approved" ? "outline" : "destructive"}>{reason}</Badge>
            </Item>
          ))}
        </List>
      )}
    </div>
  );
}

/** Repos with work that exists only on this machine, one line per busy worktree. */
export function LocalTab({ rows, onCommitMany }: { rows: RepoRow[]; onCommitMany?: () => void }) {
  if (rows.length === 0) return <Empty>Everything is committed and pushed</Empty>;
  const dirty = rows.filter((row) =>
    row.local?.worktrees.some((worktree) => worktree.changed + worktree.untracked > 0),
  );
  return (
    <div className="space-y-2">
      {onCommitMany && dirty.length > 1 && (
        <div className="flex justify-end">
          <Button variant="outline" size="xs" onClick={onCommitMany}>
            <GitCommit /> Commit in several repos
          </Button>
        </div>
      )}
      <List>
        {rows.map((row) => (
          <li key={row.key}>
            <a href={repoHref(row.key)} data-row={row.remote?.url ?? ""} className="block px-3 py-2 hover:bg-muted/50">
              <span className="text-sm">
                <span className="text-muted-foreground">{row.owner}/</span>
                {row.name}
              </span>
              <ul className="mt-1 space-y-0.5">
                {row.local?.worktrees.filter(hasLocalWork).map((worktree) => (
                  <li key={worktree.path} className="flex items-center gap-2">
                    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                      {worktree.branch ?? `detached ${worktree.head ?? ""}`}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <WorkChips {...worktree} changed={worktree.changed + worktree.conflicted} />
                    </span>
                  </li>
                ))}
              </ul>
            </a>
          </li>
        ))}
      </List>
    </div>
  );
}

/** Pull requests by other people that wait for the viewer's review. */
export function ReviewsTab({
  reviews,
  now,
  signedIn,
}: {
  reviews: Attention["reviewRequested"];
  now: number;
  signedIn: boolean;
}) {
  if (!signedIn) return <Empty>Sign in to GitHub to see review requests</Empty>;
  if (reviews.length === 0) return <Empty>No reviews requested from you</Empty>;
  return (
    <List>
      {reviews.map(({ row, pull }) => (
        <Item key={pull.url} href={pullLink(row, pull.number, pull.url)} github={pull.url}>
          <CheckIcon state={pull.checks} />
          <Lines
            title={pull.title}
            detail={`${row.owner}/${row.name} #${pull.number} by ${pull.author ?? "unknown"}, updated ${ago(pull.updatedAt, now)} ago`}
          />
          {pull.isDraft && <Badge variant="outline">draft</Badge>}
        </Item>
      ))}
    </List>
  );
}

export type IssueScope = "all" | "assigned" | "created";

/** The issues of a scope: all of them, those assigned to `viewer`, or those `viewer` opened. */
export function scopeIssues(
  issues: Attention["issues"],
  scope: IssueScope,
  viewer: string | null,
): Attention["issues"] {
  if (scope === "all") return issues;
  const me = viewer?.toLowerCase();
  if (!me) return [];
  return issues.filter(({ issue }) =>
    scope === "assigned"
      ? issue.assignees.some((login) => login.toLowerCase() === me)
      : issue.author?.toLowerCase() === me,
  );
}

/** The issue browser's filters apart from the repos, as typed. */
type IssueFields = Omit<IssueFilters, "repos">;

const STATE_LABEL: Record<IssueFilters["state"], string> = { open: "Open", closed: "Closed", all: "All" };

const FIRST_FIELDS: IssueFields = { state: "open", text: "", label: "", assignee: "", author: "" };

/**
 * `value`, once it has stopped changing for `ms` milliseconds. A null `value` (one that is not
 * ready, such as a half-typed filter) keeps the last settled one.
 */
function useSettled(value: string | null, ms: number): string | null {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === null) return;
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** The slug of the repo `repo` names (in any case) among `rows`, or null when it is not on the board. */
function chosenRepo(repo: string | null, rows: RepoRow[]): string | null {
  const wanted = repo?.toLowerCase();
  return rows.find((row) => wanted && row.remote?.slug.toLowerCase() === wanted)?.remote?.slug ?? null;
}

/**
 * The search GitHub runs for the browser: the repo `repo` when it is on the board, otherwise
 * every repo of `rows` that is on GitHub.
 */
export function issueFilters(fields: IssueFields, repo: string | null, rows: RepoRow[]): IssueFilters {
  const chosen = chosenRepo(repo, rows);
  return { ...fields, repos: chosen ? [chosen] : rows.flatMap((row) => (row.remote ? [row.remote.slug] : [])) };
}

/** Why the filters cannot be searched as typed, or null when they can. */
export function issueFieldsProblem(fields: IssueFields): string | null {
  if (SCOPE_QUALIFIER.test(fields.text)) return "Choose repositories with the repository filter, not repo: or org:";
  for (const [name, value] of [
    ["Assignee", fields.assignee],
    ["Author", fields.author],
  ] as const) {
    if (value.trim() && !LOGIN_FILTER.test(value.trim())) return `${name} is not a GitHub login or @me yet`;
  }
  return null;
}

/**
 * Issues of the repos on the board, open or closed, from GitHub search: text, repo, label,
 * assignee and author filters, read a page at a time. Each opens its page in the app. The repo
 * lives in the address, so back, reload and links from a repo page pick it.
 */
export function IssuesTab({ rows, now, signedIn }: { rows: RepoRow[]; now: number; signedIn: boolean }) {
  const [fields, setFields] = useState<IssueFields>(FIRST_FIELDS);
  const repo = chosenRepo(useIssuesRepo(), rows);
  const problem = issueFieldsProblem(fields);
  // a half-typed filter is not searched for; the last search stays up meanwhile
  const settled = useSettled(problem ? null : JSON.stringify(fields), 300);
  const filters = useMemo(
    () => issueFilters(settled ? (JSON.parse(settled) as IssueFields) : FIRST_FIELDS, repo, rows),
    [settled, repo, rows],
  );
  const search = useIssueSearch(filters, signedIn);
  // suggestions from the open issues the board polls
  const suggest = useMemo(() => {
    const labels = new Set<string>();
    const people = new Set<string>();
    for (const row of rows) {
      for (const issue of row.remote?.issues ?? []) {
        for (const label of issue.labels) labels.add(label.name);
        for (const login of [issue.author, ...issue.assignees]) if (login) people.add(login);
      }
    }
    return { labels: [...labels].sort(), people: [...people].sort() };
  }, [rows]);

  if (!signedIn) return <Empty>Sign in to GitHub to see issues</Empty>;
  if (filters.repos.length === 0) return <Empty>No repository on the board is on GitHub</Empty>;

  const set = (change: Partial<IssueFields>) => setFields((current) => ({ ...current, ...change }));
  const chooseRepo = (slug: string) => navigate(slug ? issuesHref(slug) : tabHref("issues"), true);
  const toggleMe = (field: "assignee" | "author") => set({ [field]: fields[field] === "@me" ? "" : "@me" });

  const pages = search.data?.pages ?? [];
  // an issue updated between two pages moves and can come back on the next one
  const seen = new Set<string>();
  const issues = pages.flatMap((page) => page.items).filter((issue) => !seen.has(issue.url) && seen.add(issue.url));
  const last = pages.at(-1);
  const total = pages[0]?.total ?? 0;
  return (
    <section aria-label="Issues" className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <FilterBox value={fields.text} onChange={(text) => set({ text })} label="Search issues or #number" />
        <fieldset className="flex gap-1">
          <legend className="sr-only">State</legend>
          {(Object.keys(STATE_LABEL) as IssueFilters["state"][]).map((state) => (
            <Button
              key={state}
              type="button"
              size="xs"
              variant={state === fields.state ? "secondary" : "ghost"}
              aria-pressed={state === fields.state}
              onClick={() => set({ state })}
            >
              {STATE_LABEL[state]}
            </Button>
          ))}
        </fieldset>
        <fieldset className="flex gap-1">
          <legend className="sr-only">Mine</legend>
          <Button
            type="button"
            size="xs"
            variant={fields.assignee === "@me" ? "secondary" : "ghost"}
            aria-pressed={fields.assignee === "@me"}
            onClick={() => toggleMe("assignee")}
          >
            Assigned to me
          </Button>
          <Button
            type="button"
            size="xs"
            variant={fields.author === "@me" ? "secondary" : "ghost"}
            aria-pressed={fields.author === "@me"}
            onClick={() => toggleMe("author")}
          >
            Created by me
          </Button>
        </fieldset>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={cn(SELECT, "w-full sm:w-56")}
          aria-label="Repository"
          value={repo ?? ""}
          onChange={(event) => chooseRepo(event.target.value)}
        >
          <option value="">All repositories</option>
          {rows.flatMap((row) =>
            row.remote ? (
              <option key={row.key} value={row.remote.slug}>
                {row.owner}/{row.name}
              </option>
            ) : (
              []
            ),
          )}
        </select>
        <FilterInput label="Label" value={fields.label} onChange={(label) => set({ label })} options={suggest.labels} />
        <FilterInput
          label="Assignee"
          value={fields.assignee}
          onChange={(assignee) => set({ assignee })}
          options={suggest.people}
        />
        <FilterInput
          label="Author"
          value={fields.author}
          onChange={(author) => set({ author })}
          options={suggest.people}
        />
      </div>
      {problem && (
        <p role="status" className="text-xs text-muted-foreground">
          {problem}
        </p>
      )}
      {search.isPending ? (
        <Empty>Searching issues</Empty>
      ) : issues.length === 0 && !search.error ? (
        <Empty>No issue matches the search</Empty>
      ) : (
        issues.length > 0 && <IssueList issues={issues} now={now} />
      )}
      {last && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <p aria-live="polite">
            {issues.length} of {total} {total === 1 ? "issue" : "issues"}
            {total > 1000 && ". GitHub search hands out the first 1000; narrow the search to see the others"}
            {last.incomplete && ". GitHub ran out of time, so some issues may be missing"}
          </p>
          {search.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={search.isFetchingNextPage}
              onClick={() => search.fetchNextPage()}
            >
              {search.isFetchingNextPage
                ? "Loading issues"
                : `Load ${Math.min(ISSUE_PAGE_SIZE, Math.min(total, 1000) - pages.length * ISSUE_PAGE_SIZE)} more`}
            </Button>
          )}
        </div>
      )}
      <ErrorText error={search.error} />
    </section>
  );
}

/** A small text box with suggestions, for one filter of the issue browser. */
function FilterInput({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: string[];
}) {
  const id = useId();
  return (
    <>
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={label}
        aria-label={label}
        list={id}
        className="h-8 w-full sm:w-36"
      />
      <datalist id={id}>
        {options.map((option) => (
          <option key={option} value={option} />
        ))}
      </datalist>
    </>
  );
}

function IssueList({ issues, now }: { issues: FoundIssue[]; now: number }) {
  return (
    <List>
      {issues.map((issue) => (
        <Item key={issue.url} href={issueHref(issue.slug, issue.number)} github={issue.url}>
          {issue.state === "open" ? (
            <CircleDot className="size-4 shrink-0 text-green-600" aria-label="Open" />
          ) : (
            <CircleCheck className="size-4 shrink-0 text-purple-600" aria-label="Closed" />
          )}
          <Lines
            title={issue.title}
            detail={`${issue.slug} #${issue.number} by ${issue.author ?? "unknown"}, updated ${ago(issue.updatedAt, now)} ago`}
          />
          <span className="hidden shrink-0 gap-1 sm:flex">
            {issue.labels.map((label) => (
              <Badge key={label.name} variant="outline">
                <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />
                {label.name}
              </Badge>
            ))}
          </span>
        </Item>
      ))}
    </List>
  );
}
