/** The tab bar of the board and the list behind each "needs you" tab. */

import { type InfiniteData, type UseInfiniteQueryResult, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AtSign,
  BellDot,
  BookmarkPlus,
  Check,
  CircleCheck,
  CircleDot,
  CircleX,
  Eye,
  FolderGit2,
  FunnelX,
  GitCommit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Inbox,
  type LucideIcon,
  RefreshCw,
  Search,
  Timer,
  UserCheck,
  UserRoundPlus,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import type { Attention, AttentionScope, RepoRow } from "../../shared/board.ts";
import { canCommit, commitManyLabel, hasLocalWork, isUnseen, pullNudges, scopeAttention } from "../../shared/board.ts";
import {
  type AttentionFilter,
  type FoundIssue,
  type FoundPull,
  type GreenMerge,
  INBOX_REASONS,
  type InboxItem,
  type InboxReason,
  ISSUE_PAGE_SIZE,
  ISSUE_STATES,
  LOGIN_FILTER,
  PULL_STATES,
  type PullSummary,
  SCOPE_QUALIFIER,
  SEARCH_SORTS,
  type SearchFilters,
  type SearchPage,
  type ShortcutAction,
} from "../../shared/types.ts";
import {
  ago,
  greenMergeKey,
  post,
  useConfig,
  useGreenMergeAction,
  useGreenMerges,
  useIssueSearch,
  useMarkSeen,
  usePullSearch,
  usePullsBehind,
  useSaveConfig,
  useViewer,
} from "../api.ts";
import { localResults } from "../localSearch.ts";
import {
  issueHref,
  lastTabHref,
  pullHref,
  repoHref,
  type SearchTab,
  setHashQuery,
  TABS,
  type Tab,
  useHashQuery,
} from "../route.ts";
import { currentRowUrl } from "../rowNav.ts";
import { ISSUE_NUMBER, searchesChanged } from "../searchCache.ts";
import { useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { FilterBox } from "./FilterBox.tsx";
import { ErrorText } from "./form.tsx";
import { IssueBulkBar } from "./IssueBulkBar.tsx";
import { ListLoading } from "./PageLoading.tsx";
import {
  activeFilters,
  type FilterChange,
  FilterChips,
  FilterPopover,
  FiltersPopover,
  MineToggles,
  SortMenu,
  TOUCH,
} from "./SearchFilterBar.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { SuggestBox } from "./SuggestBox.tsx";
import { CheckIcon, ChecksLink, MergeBadge, REVIEW_LABEL, WorkChips } from "./status.tsx";

const TAB_LABEL: Record<Tab, string> = {
  attention: "Needs attention",
  local: "Uncommitted or unpushed",
  reviews: "Reviews",
  pulls: "Pull requests",
  deps: "Dependency updates",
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
  pulls: "goPulls",
  deps: "goDeps",
  issues: "goIssues",
  repos: "goRepos",
  pins: "goPins",
  activity: "goActivity",
  releases: "goReleases",
} as const satisfies Record<Tab, ShortcutAction>;

/** Tabs whose count is how many there are rather than how many want something. */
const TOTAL_TABS = new Set<Tab>(["repos", "pins"]);

/** How far the tab bar fades out at an end with tabs scrolled out of sight. */
const TAB_FADE = "2.5rem";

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
  // which ends have tabs scrolled out of sight, to fade them out there
  const [hidden, setHidden] = useState({ start: false, end: false });
  useEffect(() => {
    const bar = nav.current;
    if (!bar) return;
    const update = () => {
      // a pixel of slack: the scroll position can be fractional on high-density screens
      const start = bar.scrollLeft > 1;
      const end = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1;
      setHidden((before) => (before.start === start && before.end === end ? before : { start, end }));
    };
    update();
    bar.addEventListener("scroll", update, { passive: true });
    // the bar follows the window, the list its tabs, whose counts change width as they update
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    if (bar.firstElementChild) observer.observe(bar.firstElementChild);
    return () => {
      bar.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, []);
  const fade =
    hidden.start || hidden.end
      ? `linear-gradient(to right, ${hidden.start ? "transparent" : "black"}, black ${TAB_FADE}, black calc(100% - ${TAB_FADE}), ${hidden.end ? "transparent" : "black"})`
      : undefined;
  // no scrollbar: the bar is often only a few pixels too wide for the page width, and a scrollbar
  // there looks broken. A fade marks the end that has more tabs; the bar scrolls by swipe, wheel
  // or keyboard, and the current tab is kept in view.
  return (
    <nav
      ref={nav}
      aria-label="Board"
      className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{ maskImage: fade }}
    >
      <ul className="flex min-w-max gap-1 border-b">
        {TABS.map((name) => (
          <li key={name}>
            <a
              href={lastTabHref(name)}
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
function Item({
  href,
  github,
  lead,
  trail,
  children,
}: {
  href: string;
  github: string | undefined;
  /** A control before the link, such as the tick box of a browser that can change many items at once. */
  lead?: ReactNode;
  /** Controls after the link, such as the auto-merge button of a pull request. */
  trail?: ReactNode;
  children: ReactNode;
}) {
  const external = !href.startsWith("#");
  return (
    <li className="flex items-center">
      {lead}
      <a
        href={href}
        data-row={github ?? ""}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted/50"
        {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
      >
        {children}
      </a>
      {trail}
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

/** The scope of the attention tab when no filter is chosen: everything. */
const EVERYTHING: AttentionScope = { repos: [], reasons: [], unseen: false };
/** The icon of each reason an item is in the inbox. */
const REASON_ICON: Record<InboxReason, LucideIcon> = {
  assigned: UserCheck,
  "review-requested": Eye,
  mentioned: AtSign,
};
/** The key of Everything among the saved filters, whose names are never empty. */
const EVERYTHING_NAME = "";

/** The scope the address of the attention tab asks for; unknown reasons are left out. */
export function scopeOfQuery(query: URLSearchParams): AttentionScope {
  const list = (name: string) => query.get(name)?.split(",").filter(Boolean) ?? [];
  return {
    repos: list("repos"),
    reasons: list("reasons").filter((reason): reason is InboxReason => Object.hasOwn(INBOX_REASONS, reason)),
    unseen: query.get("unseen") === "1",
  };
}

/** The names of the attention tab's address that hold `scope`. */
export function queryOfScope(scope: AttentionScope): Record<string, string | undefined> {
  return { repos: scope.repos.join(","), reasons: scope.reasons.join(","), unseen: scope.unseen ? "1" : undefined };
}

/** True when two scopes show the same, whatever the order or case of their repos and reasons. */
function sameScope(a: AttentionScope, b: AttentionScope): boolean {
  const key = (scope: AttentionScope) =>
    JSON.stringify([scope.repos.map((slug) => slug.toLowerCase()).sort(), [...scope.reasons].sort(), scope.unseen]);
  return key(a) === key(b);
}

/**
 * Failing default branches, the viewer's own pull requests that want something, and the inbox:
 * issues assigned to them, review requests and mentions, each marked when it changed since it was
 * last seen. Filters narrow the tab to some repos, reasons or unseen items, and can be saved.
 */
export function AttentionTab({
  attention,
  rows,
  seen,
  inboxError,
  leftOut,
  now,
}: {
  attention: Attention;
  rows: RepoRow[];
  seen: Record<string, string>;
  inboxError: string | null;
  /** Matches the inbox searches found past what they read (see Snapshot). */
  leftOut: number;
  now: number;
}) {
  const config = useConfig();
  const saveConfig = useSaveConfig();
  const markSeen = useMarkSeen();
  // in the address, so back and reload keep it
  const scope = scopeOfQuery(useHashQuery());
  const setScope = (next: AttentionScope) => setHashQuery(queryOfScope(next));
  const shown = scopeAttention(attention, scope, seen);
  const saved = config?.attentionFilters ?? [];
  const saveFilters = (attentionFilters: AttentionFilter[]) => {
    if (config) saveConfig({ ...config, attentionFilters });
  };
  const unseen = shown.inbox.filter(({ item }) => isUnseen(item, seen)).map(({ item }) => item);
  const toggleReason = (reason: InboxReason) =>
    setScope({
      ...scope,
      reasons: scope.reasons.includes(reason) ? scope.reasons.filter((r) => r !== reason) : [...scope.reasons, reason],
    });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <RepoPicker rows={rows} chosen={scope.repos} onChange={(repos) => setScope({ ...scope, repos })} />
        <Segmented
          label="Saved filters"
          value={
            sameScope(scope, EVERYTHING) ? EVERYTHING_NAME : saved.find((filter) => sameScope(scope, filter))?.name
          }
          options={[
            { value: EVERYTHING_NAME, label: "Everything" },
            ...saved.map((filter) => ({
              value: filter.name,
              label: filter.name,
              remove: {
                label: `Delete the filter ${filter.name}`,
                onClick: () => saveFilters(saved.filter((other) => other.name !== filter.name)),
              },
            })),
          ]}
          onChange={(name) => {
            const filter = saved.find((other) => other.name === name);
            setScope(filter ? { repos: filter.repos, reasons: filter.reasons, unseen: filter.unseen } : EVERYTHING);
          }}
        />
        <fieldset className="flex flex-wrap gap-1">
          <legend className="sr-only">Show</legend>
          {(Object.keys(INBOX_REASONS) as InboxReason[]).map((reason) => {
            const Icon = REASON_ICON[reason];
            return (
              <Button
                key={reason}
                type="button"
                size="xs"
                variant={scope.reasons.includes(reason) ? "secondary" : "ghost"}
                aria-pressed={scope.reasons.includes(reason)}
                onClick={() => toggleReason(reason)}
              >
                <Icon aria-hidden />
                {INBOX_REASONS[reason]}
              </Button>
            );
          })}
          <Button
            type="button"
            size="xs"
            variant={scope.unseen ? "secondary" : "ghost"}
            aria-pressed={scope.unseen}
            onClick={() => setScope({ ...scope, unseen: !scope.unseen })}
          >
            <BellDot aria-hidden />
            Unseen only
          </Button>
        </fieldset>
        {!sameScope(scope, EVERYTHING) && !saved.some((filter) => sameScope(scope, filter)) && (
          <SaveFilter
            taken={saved.map((filter) => filter.name)}
            onSave={(name) => saveFilters([...saved, { name, ...scope }])}
          />
        )}
      </div>
      {shown.failingCi.length + shown.myPulls.length + shown.inbox.length === 0 ? (
        <Empty>Nothing needs you right now</Empty>
      ) : (
        <>
          {shown.inbox.length > 0 && (
            <section className="overflow-hidden rounded-lg border bg-card">
              <h3 className="flex items-center gap-1.5 border-b bg-muted/40 px-3 py-1 text-xs font-medium text-muted-foreground">
                <Inbox className="size-3.5" />
                For you
                {unseen.length > 0 && (
                  <Button type="button" size="xs" variant="ghost" className="ml-auto" onClick={() => markSeen(unseen)}>
                    <Check /> Mark {unseen.length} seen
                  </Button>
                )}
              </h3>
              <ul className="divide-y">
                {shown.inbox.map(({ item }) => (
                  <InboxRow
                    key={item.url}
                    item={item}
                    isNew={isUnseen(item, seen)}
                    now={now}
                    onSeen={() => markSeen([item])}
                  />
                ))}
              </ul>
            </section>
          )}
          {shown.failingCi.length > 0 && (
            <List icon={CircleX} title="Failing on default branch">
              {shown.failingCi.map((row) => (
                <Item key={row.key} href={repoHref(row.key)} github={row.remote?.url}>
                  <ChecksLink repoKey={row.key} state={row.remote?.defaultBranchChecks ?? null} />
                  <Lines title={`${row.owner}/${row.name}`} detail={row.remote?.defaultBranch} />
                </Item>
              ))}
            </List>
          )}
          {shown.myPulls.length > 0 && (
            <List icon={GitPullRequest} title="Your pull requests">
              {shown.myPulls.map(({ row, pull, reason }) => (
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
        </>
      )}
      {leftOut > 0 && (
        <p className="text-xs text-muted-foreground">
          The inbox reads the newest 100 of each kind from all of GitHub; {leftOut} more matched, some perhaps in repos
          not on the board. Narrow it with the Issues or Pull requests tab.
        </p>
      )}
      {inboxError && <p className="text-xs text-muted-foreground">Could not read your inbox: {inboxError}</p>}
    </div>
  );
}

/**
 * One inbox item: a link to its page in the app, which also marks it seen, and a button that marks
 * it seen without opening it. A dot marks an item that changed since it was last seen.
 */
function InboxRow({ item, isNew, now, onSeen }: { item: InboxItem; isNew: boolean; now: number; onSeen: () => void }) {
  const Icon = item.kind === "pull" ? GitPullRequest : CircleDot;
  return (
    <li className="flex items-center hover:bg-muted/50">
      <a
        href={item.kind === "pull" ? pullHref(item.slug, item.number) : issueHref(item.slug, item.number)}
        data-row={item.url}
        onClick={onSeen}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left text-sm"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", isNew ? "bg-blue-500" : "bg-transparent")}>
          {isNew && <span className="sr-only">Changed since you last saw it</span>}
        </span>
        <Icon className="size-4 shrink-0 text-green-600" aria-label={item.kind === "pull" ? "Pull request" : "Issue"} />
        <Lines
          title={<span className={cn(isNew && "font-medium")}>{item.title}</span>}
          detail={`${item.slug} #${item.number} by ${item.author ?? "unknown"}, updated ${ago(item.updatedAt, now)} ago`}
        />
        <span className="hidden shrink-0 gap-1 sm:flex">
          {item.reasons.map((reason) => (
            <Badge key={reason} variant="outline">
              {INBOX_REASONS[reason]}
            </Badge>
          ))}
        </span>
      </a>
      {isNew && (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="mr-2"
          aria-label={`Mark ${item.slug} #${item.number} seen`}
          title="Mark seen"
          onClick={onSeen}
        >
          <Check />
        </Button>
      )}
    </li>
  );
}

/** The slugs of `chosen` that are not a GitHub repo among `rows`, whatever their case. */
export function reposNotShown(chosen: string[], rows: RepoRow[]): string[] {
  const shown = new Set(rows.flatMap((row) => (row.remote ? [row.key] : [])));
  return chosen.filter((slug) => !shown.has(slug.toLowerCase()));
}

/**
 * The board's GitHub repos to tick, for the repos an attention filter shows. Repos a saved filter
 * names that are no longer shown on the board are listed too, so they can be unticked.
 */
function RepoPicker({
  rows,
  chosen,
  onChange,
}: {
  rows: RepoRow[];
  chosen: string[];
  onChange: (repos: string[]) => void;
}) {
  const picked = new Set(chosen.map((slug) => slug.toLowerCase()));
  const toggle = (slug: string) =>
    onChange(
      picked.has(slug.toLowerCase())
        ? chosen.filter((other) => other.toLowerCase() !== slug.toLowerCase())
        : [...chosen, slug],
    );
  const gone = reposNotShown(chosen, rows);
  return (
    <FilterPopover label="Repositories" icon={FolderGit2} count={chosen.length} className="p-2">
      <fieldset className="max-h-72 min-w-0 overflow-x-hidden overflow-y-auto">
        <legend className="px-1 pb-1 text-xs font-medium text-muted-foreground">
          Show only these, or all when none is ticked
        </legend>
        {rows.flatMap((row) =>
          row.remote ? (
            <label
              key={row.key}
              className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted pointer-coarse:min-h-11"
            >
              <input type="checkbox" checked={picked.has(row.key)} onChange={() => toggle(row.remote?.slug ?? "")} />
              <span className="truncate">
                {row.owner}/{row.name}
              </span>
            </label>
          ) : (
            []
          ),
        )}
        {gone.map((slug) => (
          <label
            key={slug}
            className="flex items-center gap-2 rounded-md px-1 py-1 text-muted-foreground hover:bg-muted pointer-coarse:min-h-11"
          >
            <input type="checkbox" checked onChange={() => toggle(slug)} />
            <span className="truncate">{slug} (not on the board)</span>
          </label>
        ))}
      </fieldset>
      {chosen.length > 0 && (
        <div className="mt-2 flex justify-end border-t pt-2">
          <Button type="button" variant="ghost" size="xs" className={TOUCH} onClick={() => onChange([])}>
            <FunnelX aria-hidden />
            Show all repositories
          </Button>
        </div>
      )}
    </FilterPopover>
  );
}

/** A name box and button that save the filters chosen now under that name. */
function SaveFilter({ taken, onSave }: { taken: string[]; onSave: (name: string) => void }) {
  const [name, setName] = useState("");
  const clean = name.trim();
  const problem = taken.includes(clean) ? "A filter has that name" : null;
  return (
    <form
      className="ml-auto flex items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!clean || problem) return;
        onSave(clean);
        setName("");
      }}
    >
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Filter name"
        aria-label="Name of the filter to save"
        maxLength={60}
        className={cn("h-8 w-32", TOUCH)}
        title={problem ?? undefined}
      />
      <Button type="submit" size="sm" variant="outline" className={TOUCH} disabled={!clean || problem !== null}>
        <BookmarkPlus aria-hidden />
        Save filter
      </Button>
    </form>
  );
}

/** Repos with work that exists only on this machine, one line per busy worktree. */
export function LocalTab({ rows, onCommitMany }: { rows: RepoRow[]; onCommitMany?: () => void }) {
  if (rows.length === 0) return <Empty>Everything is committed and pushed</Empty>;
  // the dialog commits in one worktree as well: AI messages, then commit and push in one go
  const committable = rows.map((row) => (row.local?.worktrees ?? []).filter(canCommit).length);
  const repos = committable.filter((count) => count > 0).length;
  const worktrees = committable.reduce((sum, count) => sum + count, 0);
  return (
    <div className="space-y-2">
      {onCommitMany && worktrees > 0 && (
        <div className="flex justify-end">
          <Button variant="outline" size="xs" onClick={onCommitMany}>
            <GitCommit /> {commitManyLabel(repos, worktrees)}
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

/** A browser's filters apart from the repos, as typed. */
type SearchFields<State extends string> = Omit<SearchFilters<State>, "repos">;

const STATE_LABEL: Record<(typeof PULL_STATES)[number], string> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  all: "All",
};

/** The icon of each state filter of a browser, drawn as in its list; "all" has none. */
const STATE_ICON: Record<SearchTab, Partial<Record<string, ReactNode>>> = {
  issues: {
    open: <CircleDot aria-hidden className="size-3 shrink-0 text-green-600" />,
    closed: <CircleCheck aria-hidden className="size-3 shrink-0 text-merged" />,
  },
  pulls: {
    open: <GitPullRequest aria-hidden className="size-3 shrink-0 text-green-600" />,
    merged: <GitMerge aria-hidden className="size-3 shrink-0 text-merged" />,
    closed: <GitPullRequestClosed aria-hidden className="size-3 shrink-0 text-red-600" />,
  },
};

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

/** The search fields the address of a browser asks for; a state it does not have is the first one. */
export function searchFieldsOfQuery<State extends string>(
  query: URLSearchParams,
  states: readonly [State, ...State[]],
): SearchFields<State> {
  const state = query.get("state");
  const sort = query.get("sort");
  const label = query.get("label") ?? "";
  const assignee = query.get("assignee") ?? "";
  return {
    state: states.find((name) => name === state) ?? states[0],
    text: query.get("q") ?? "",
    label,
    assignee,
    author: query.get("author") ?? "",
    // a label or assignee named in the address wins over "no label" or "no assignee", which would match nothing with it
    noLabel: query.get("nolabel") === "1" && !label.trim(),
    noAssignee: query.get("noassignee") === "1" && !assignee.trim(),
    sort: SEARCH_SORTS.find((name) => name === sort) ?? SEARCH_SORTS[0],
  };
}

/** The slug of the repo `repo` names (in any case) among `rows`, or null when it is not on the board. */
function chosenRepo(repo: string | null, rows: RepoRow[]): string | null {
  const wanted = repo?.toLowerCase();
  return rows.find((row) => wanted && row.remote?.slug.toLowerCase() === wanted)?.remote?.slug ?? null;
}

/**
 * The slugs among `slugs` that `text` names in full, ignoring case: the repo name, or the whole
 * slug when `text` has a "/". Any other text, such as a word that is only part of a name, names none.
 */
export function reposNamed(text: string, slugs: string[]): string[] {
  const needle = text.trim().toLowerCase();
  const named = (slug: string) => (needle.includes("/") ? slug : slug.slice(slug.indexOf("/") + 1));
  return slugs.filter((slug) => named(slug).toLowerCase() === needle);
}

/**
 * The search GitHub runs for a browser: the repo `repo` when it is on the board, otherwise
 * every repo of `rows` that is on GitHub. GitHub search does not look at repo names, so without a
 * chosen repo, text that is the name of some repos searches all their items instead.
 */
export function searchFilters<State extends string>(
  fields: SearchFields<State>,
  repo: string | null,
  rows: RepoRow[],
): SearchFilters<State> {
  const chosen = chosenRepo(repo, rows);
  if (chosen) return { ...fields, repos: [chosen] };
  const slugs = rows.flatMap((row) => (row.remote ? [row.remote.slug] : []));
  const named = reposNamed(fields.text, slugs);
  return named.length > 0 ? { ...fields, text: "", repos: named } : { ...fields, repos: slugs };
}

/** Why the filters cannot be searched as typed, or null when they can. */
export function searchFieldsProblem(fields: SearchFields<string>): string | null {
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
 * assignee and author filters and an order, read a page at a time. Each opens its page in the
 * app; ticked ones can be closed, reopened, labelled or assigned together (ADR 0024). The repo
 * lives in the address, so back, reload and links from a repo page pick it; a repo page passes
 * its own as `repo`, and the filter is not shown.
 */
export function IssuesTab({
  rows,
  now,
  signedIn,
  repo,
  aside,
}: {
  rows: RepoRow[];
  now: number;
  signedIn: boolean;
  /** The slug of the one repo to show, on a repo page. */
  repo?: string;
  /** Controls at the end of the filter row, such as "New issue". */
  aside?: ReactNode;
}) {
  const open = useMemo(
    () =>
      rows.flatMap((row) =>
        (row.remote?.issues ?? []).map(
          (issue): FoundIssue => ({ ...issue, slug: row.remote?.slug ?? "", state: "open" }),
        ),
      ),
    [rows],
  );
  return (
    <SearchBrowser
      tab="issues"
      noun={["issue", "issues"]}
      states={ISSUE_STATES}
      useSearch={useIssueSearch}
      rows={rows}
      signedIn={signedIn}
      fixedRepo={repo}
      aside={aside}
      list={(issues, ticks) => <IssueList issues={issues} now={now} ticks={ticks} />}
      bulk={(selected, clear, done) => <IssueBulkBar selected={selected} onClear={clear} onDone={done} />}
      board={open}
      fallback={repo ? open : undefined}
    />
  );
}

/** The ticked items of a browser by URL, and a way to tick one, or with shift the run from the last one ticked. */
interface Ticks {
  has: (url: string) => boolean;
  toggle: (url: string, run: boolean) => void;
}

/** Pull requests of the repos on the board, open, merged or closed, searched as the Issues tab searches issues. */
export function PullsTab({
  rows,
  now,
  signedIn,
  repo,
  aside,
}: {
  rows: RepoRow[];
  now: number;
  signedIn: boolean;
  /** The slug of the one repo to show, on a repo page. */
  repo?: string;
  /** Controls at the end of the filter row. */
  aside?: ReactNode;
}) {
  const board = useMemo(() => boardPulls(rows), [rows]);
  const open = useMemo(
    () =>
      rows.flatMap((row) =>
        (row.remote?.pulls ?? []).map(
          (pull): FoundPull => ({ ...pull, slug: row.remote?.slug ?? "", state: "open", assignees: [], labels: [] }),
        ),
      ),
    [rows],
  );
  return (
    <SearchBrowser
      tab="pulls"
      noun={["pull request", "pull requests"]}
      states={PULL_STATES}
      useSearch={usePullSearch}
      rows={rows}
      signedIn={signedIn}
      fixedRepo={repo}
      aside={aside}
      list={(pulls) => <PullList pulls={pulls} now={now} board={board} />}
      board={open}
      fallback={repo ? open : undefined}
    />
  );
}

/** The open pull requests the board polls, by lower-cased `slug#number`, for what search does not tell. */
function boardPulls(rows: RepoRow[]): Map<string, PullSummary> {
  const pulls = new Map<string, PullSummary>();
  for (const row of rows) {
    for (const pull of row.remote?.pulls ?? []) pulls.set(`${row.remote?.slug.toLowerCase()}#${pull.number}`, pull);
  }
  return pulls;
}

/** What a browser's search hook hands back (see `useIssueSearch`). */
type SearchResult<Item> = UseInfiniteQueryResult<InfiniteData<SearchPage<Item>>>;

/**
 * The issue or pull request browser of the board, or of one repo when `fixedRepo` names it;
 * `useSearch` must be the same hook on every render. With `bulk`, items can be ticked and `bulk`
 * draws what can be done to them. Typed text filters what the app holds (localSearch.ts), and is
 * searched for on GitHub only on Enter, which the address keeps as `gh=1`.
 */
function SearchBrowser<State extends string, Item extends FoundIssue | FoundPull>({
  tab,
  noun: [one, many],
  states,
  useSearch,
  rows: allRows,
  signedIn,
  fixedRepo,
  aside,
  list,
  bulk,
  board,
  fallback,
}: {
  tab: SearchTab;
  noun: [string, string];
  states: readonly [State, ...State[]];
  useSearch: (filters: SearchFilters<State>, enabled: boolean) => SearchResult<Item>;
  rows: RepoRow[];
  signedIn: boolean;
  fixedRepo?: string;
  aside?: ReactNode;
  list: (items: Item[], ticks: Ticks | undefined) => ReactNode;
  bulk?: (selected: Item[], clear: () => void, done: (keep: Set<string>) => void) => ReactNode;
  /** The open items the board last read, of every repo. */
  board: Item[];
  /** What to list when GitHub search cannot be asked (signed out): the open items the board last read. */
  fallback?: Item[];
}) {
  const rows = useMemo(
    () => (fixedRepo ? allRows.filter((row) => row.remote?.slug.toLowerCase() === fixedRepo.toLowerCase()) : allRows),
    [allRows, fixedRepo],
  );
  // every field is in the address, so back, reload and the "Board" link return to the same search
  const query = useHashQuery();
  const fields = searchFieldsOfQuery(query, states);
  // typed text is matched against what the app holds; GitHub searches it only once sent there, or
  // at once for a number, which reads that item of each repo rather than search
  const text = fields.text.trim();
  const toGitHub = text !== "" && (query.get("gh") === "1" || ISSUE_NUMBER.test(text));
  const plainFields = { ...fields, text: "" };
  const githubFields = toGitHub ? fields : plainFields;
  // what is searched while the fields have a problem: the address's own fields only when they have none
  const [first] = useState(() =>
    searchFieldsProblem(githubFields) ? searchFieldsOfQuery(new URLSearchParams(), states) : githubFields,
  );
  const repo = chosenRepo(fixedRepo ?? query.get("repo"), rows);
  const problem = searchFieldsProblem(githubFields);
  const viewer = useViewer();
  // a half-typed filter is not searched for; the last search stays up meanwhile
  const settled = useSettled(problem ? null : JSON.stringify(githubFields), 300);
  const searched = useMemo(() => (settled ? (JSON.parse(settled) as SearchFields<State>) : first), [settled, first]);
  const filters = useMemo(() => searchFilters(searched, repo, rows), [searched, repo, rows]);
  // the text matched repo names, so it was not handed to GitHub search
  const byRepoName = searched.text.trim() !== "" && filters.text === "";
  const search = useSearch(filters, signedIn);
  // whether the results held are those of `wanted`, not of an earlier search kept up meanwhile
  const holds = (wanted: SearchFields<State>) =>
    !search.isPlaceholderData && JSON.stringify(searched) === JSON.stringify(wanted);
  // GitHub's results are listed once they are those of the text as typed; until then the text is
  // matched against what the app holds, from the search without text
  const showGitHub = !text || (toGitHub && holds(githubFields));
  const waiting = toGitHub && !showGitHub && !problem;
  const plainLoaded = holds(plainFields);
  // what is ticked belongs to one search; another one starts with nothing ticked
  const filtersKey = JSON.stringify(filters);
  const [tick, setTick] = useState<{ key: string; urls: Set<string>; last: string | null }>({
    key: filtersKey,
    urls: new Set(),
    last: null,
  });
  const ticked = tick.key === filtersKey ? tick.urls : new Set<string>();
  // set each render once the list is known, for the shortcut that ticks the row moved to
  const ticksNow = useRef<Ticks | undefined>(undefined);
  useShortcut("tickRow", () => {
    const url = currentRowUrl();
    if (ticksNow.current && url) ticksNow.current.toggle(url, false);
  });
  // suggestions from the open issues and pull requests the board polls
  const suggest = useMemo(() => {
    const labels = new Set<string>();
    const people = new Set<string>();
    for (const row of rows) {
      for (const issue of row.remote?.issues ?? []) {
        for (const label of issue.labels) labels.add(label.name);
        for (const login of [issue.author, ...issue.assignees]) if (login) people.add(login);
      }
      for (const pull of row.remote?.pulls ?? []) if (pull.author) people.add(pull.author);
    }
    return { labels: [...labels].sort(), people: [...people].sort() };
  }, [rows]);

  if (!signedIn) {
    if (!fallback) return <Empty>Sign in to GitHub to see {many}</Empty>;
    return (
      <section aria-label={TAB_LABEL[tab]} className="space-y-2">
        <p className="text-xs text-muted-foreground">
          The open {many} the board last read. Sign in to GitHub to search, filter and change them.
        </p>
        {fallback.length === 0 ? <Empty>No open {many}</Empty> : list(fallback, undefined)}
      </section>
    );
  }
  if (filters.repos.length === 0) return <Empty>No repository on the board is on GitHub</Empty>;

  const set = (change: Partial<SearchFields<State>> & Pick<FilterChange, "repo">) =>
    setHashQuery({
      ...(change.repo !== undefined && { repo: change.repo }),
      ...(change.state !== undefined && { state: change.state === states[0] ? undefined : change.state }),
      // other text is matched locally again until it is sent to GitHub
      ...(change.text !== undefined && { q: change.text, gh: undefined }),
      ...(change.label !== undefined && { label: change.label }),
      ...(change.assignee !== undefined && { assignee: change.assignee }),
      // "no label" and a label filter rule each other out, as do "no assignee" and an assignee; a
      // hidden "no label" is dropped too, so clearing a label never turns it back on
      ...(change.label !== undefined && { nolabel: undefined }),
      ...(change.assignee !== undefined && { noassignee: undefined }),
      ...(change.noLabel !== undefined && { nolabel: change.noLabel ? "1" : undefined, label: undefined }),
      ...(change.noAssignee !== undefined && {
        noassignee: change.noAssignee ? "1" : undefined,
        assignee: undefined,
      }),
      ...(change.author !== undefined && { author: change.author }),
      ...(change.sort !== undefined && { sort: change.sort === SEARCH_SORTS[0] ? undefined : change.sort }),
    });
  const chooseRepo = (slug: string) => set({ repo: slug });
  // a change from the filter controls, which never touch the state
  const change = (filters: FilterChange) => set(filters);
  const active = activeFilters(fields, fixedRepo ? null : repo);

  const pages = search.data?.pages ?? [];
  // an item updated between two pages moves and can come back on the next one
  const seen = new Set<string>();
  const loaded = pages.flatMap((page) => page.items).filter((item) => !seen.has(item.url) && seen.add(item.url));
  const last = pages.at(-1);
  const total = pages[0]?.total ?? 0;
  const done = plainLoaded && Boolean(last) && !last?.incomplete && !search.hasNextPage && total <= 1000;
  const local = showGitHub
    ? null
    : localResults(
        tab,
        searchFilters(plainFields, repo, rows),
        text,
        { items: plainLoaded ? loaded : [], done },
        board,
        rows,
        viewer,
      );
  const items = local ? local.items : loaded;
  const sendToGitHub = () => {
    if (fields.text.trim()) setHashQuery({ gh: "1" });
  };
  const selected = items.filter((item) => ticked.has(item.url));
  const setTicked = (urls: Set<string>, last: string | null) => setTick({ key: filtersKey, urls, last });
  const ticks: Ticks | undefined = bulk && {
    has: (url) => ticked.has(url),
    toggle: (url, run) => {
      const on = !ticked.has(url);
      const next = new Set(ticked);
      const from = tick.key === filtersKey && tick.last ? items.findIndex((item) => item.url === tick.last) : -1;
      const to = items.findIndex((item) => item.url === url);
      const span = run && from >= 0 ? items.slice(Math.min(from, to), Math.max(from, to) + 1) : [{ url }];
      for (const item of span) on ? next.add(item.url) : next.delete(item.url);
      setTicked(next, url);
    },
  };
  ticksNow.current = ticks;
  return (
    <section aria-label={TAB_LABEL[tab]} className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <FiltersPopover
            fields={fields}
            active={active}
            suggest={suggest}
            onChange={change}
            repoPicker={
              !fixedRepo && (
                <RepoFilter
                  repo={repo}
                  slugs={rows.flatMap((row) => (row.remote ? [row.remote.slug] : []))}
                  onChoose={chooseRepo}
                />
              )
            }
          />
          <FilterBox
            value={fields.text}
            onChange={(text) => set({ text })}
            onEnter={sendToGitHub}
            label={`Search ${many} or #number`}
            className="min-w-0 flex-1 sm:w-64 sm:flex-none"
          />
        </div>
        <Segmented
          label="State"
          value={fields.state}
          options={states.map((state) => ({
            value: state,
            label: (
              <>
                {STATE_ICON[tab][state]}
                {STATE_LABEL[state as keyof typeof STATE_LABEL]}
              </>
            ),
          }))}
          onChange={(state) => set({ state } as Partial<SearchFields<State>>)}
        />
        <MineToggles fields={fields} onChange={change} />
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <SortMenu sort={fields.sort ?? SEARCH_SORTS[0]} onChange={(sort) => change({ sort })} />
          {aside}
        </div>
      </div>
      <FilterChips active={active} onChange={change} />
      {problem && (
        <p role="status" className="text-xs text-muted-foreground">
          {problem}
        </p>
      )}
      {byRepoName && showGitHub && !problem && (
        <p role="status" className="text-xs text-muted-foreground">
          {`Showing ${many} of ${filters.repos.length === 1 ? filters.repos[0] : `${filters.repos.length} repositories`}. Put the text in quotes and press Enter to search titles and descriptions instead.`}
        </p>
      )}
      {bulk && items.length > 0 && !search.isPending && (
        <TickAll
          count={items.length}
          ticked={selected.length}
          onChange={(all) => setTicked(all ? new Set(items.map((item) => item.url)) : new Set(), null)}
        />
      )}
      {bulk?.(
        selected,
        () => setTicked(new Set(), null),
        (keep) => setTicked(keep, null),
      )}
      {search.isPending && items.length === 0 ? (
        <ListLoading label={`Searching ${many}`} />
      ) : items.length === 0 && !search.error ? (
        <Empty>No {one} matches the search</Empty>
      ) : (
        items.length > 0 && list(items, ticks)
      )}
      {local ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <p aria-live="polite">
            {waiting
              ? `Searching GitHub for "${text}"`
              : `${items.length} ${items.length === 1 ? one : many}${
                  local.complete
                    ? ` with the text in the repo, title${tab === "issues" ? ", author or labels" : " or author"}`
                    : " among those already read; GitHub may hold more"
                }${local.qualifiers.length > 0 ? `. Press Enter to apply ${local.qualifiers.join(" ")} on GitHub` : ""}`}
          </p>
          {plainLoaded && search.hasNextPage && !waiting && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={search.isFetchingNextPage}
              onClick={() => search.fetchNextPage()}
            >
              {search.isFetchingNextPage
                ? `Loading ${many}`
                : `Load ${Math.min(ISSUE_PAGE_SIZE, Math.min(total, 1000) - pages.length * ISSUE_PAGE_SIZE)} more`}
            </Button>
          )}
          {!waiting && (
            <Button type="button" variant="outline" size="xs" onClick={sendToGitHub}>
              <Search /> Search GitHub
              <span className="text-muted-foreground">Enter</span>
            </Button>
          )}
        </div>
      ) : (
        last && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <p aria-live="polite">
              {items.length} of {total} {total === 1 ? one : many}
              {total > 1000 && ". GitHub search hands out the first 1000; narrow the search to see the others"}
              {last.incomplete && `. GitHub ran out of time, so some ${many} may be missing`}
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
                  ? `Loading ${many}`
                  : `Load ${Math.min(ISSUE_PAGE_SIZE, Math.min(total, 1000) - pages.length * ISSUE_PAGE_SIZE)} more`}
              </Button>
            )}
          </div>
        )
      )}
      <ErrorText error={search.error} />
    </section>
  );
}

const ALL_REPOS = "All repositories";

/** A searchable picker of the repo a browser shows; what is typed only narrows the list. */
function RepoFilter({
  repo,
  slugs,
  onChoose,
}: {
  repo: string | null;
  slugs: string[];
  onChoose: (slug: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <SuggestBox
      label="Repository"
      placeholder={ALL_REPOS}
      text={draft ?? repo ?? ""}
      selected={repo ?? ALL_REPOS}
      options={[ALL_REPOS, ...slugs]}
      strict
      onType={setDraft}
      onPick={(option) => {
        setDraft(null);
        onChoose(option === ALL_REPOS ? "" : option);
      }}
      onDismiss={() => setDraft(null)}
      className="w-full"
    />
  );
}

function Labels({ labels }: { labels: FoundIssue["labels"] }) {
  return (
    <span className="hidden shrink-0 gap-1 sm:flex">
      {labels.map((label) => (
        <Badge key={label.name} variant="outline">
          <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />
          {label.name}
        </Badge>
      ))}
    </span>
  );
}

/** The tick box over a browser's list that ticks every item loaded, or none. */
function TickAll({ count, ticked, onChange }: { count: number; ticked: number; onChange: (all: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.indeterminate = ticked > 0 && ticked < count;
  }, [ticked, count]);
  return (
    <label className="flex w-fit cursor-pointer items-center gap-2 px-3 text-xs text-muted-foreground">
      <input
        ref={box}
        type="checkbox"
        className="size-4 accent-primary"
        checked={ticked > 0 && ticked === count}
        onChange={() => onChange(ticked < count)}
      />
      {ticked === count ? `All ${count} loaded selected` : `Select all ${count} loaded`}
      <span className="hidden sm:inline">(shift-click selects a run)</span>
    </label>
  );
}

function IssueList({ issues, now, ticks }: { issues: FoundIssue[]; now: number; ticks?: Ticks }) {
  return (
    <List>
      {issues.map((issue) => (
        <Item
          key={issue.url}
          href={issueHref(issue.slug, issue.number)}
          github={issue.url}
          lead={
            ticks && (
              <input
                type="checkbox"
                className="ml-3 size-4 shrink-0 accent-primary"
                aria-label={`Select ${issue.slug}#${issue.number}`}
                checked={ticks.has(issue.url)}
                onChange={(event) => ticks.toggle(issue.url, (event.nativeEvent as MouseEvent).shiftKey)}
              />
            )
          }
        >
          {issue.state === "open" ? (
            <CircleDot className="size-4 shrink-0 text-green-600" aria-label="Open" />
          ) : (
            <CircleCheck className="size-4 shrink-0 text-merged" aria-label="Closed" />
          )}
          <Lines
            title={issue.title}
            detail={`${issue.slug} #${issue.number} by ${issue.author ?? "unknown"}, updated ${ago(issue.updatedAt, now)} ago`}
          />
          <Labels labels={issue.labels} />
        </Item>
      ))}
    </List>
  );
}

function PullStateIcon({ pull }: { pull: FoundPull }) {
  if (pull.state === "merged") return <GitMerge className="size-4 shrink-0 text-merged" aria-label="Merged" />;
  if (pull.state === "closed") {
    return <GitPullRequestClosed className="size-4 shrink-0 text-red-600" aria-label="Closed" />;
  }
  if (pull.isDraft) {
    return <GitPullRequestDraft className="size-4 shrink-0 text-muted-foreground" aria-label="Draft" />;
  }
  return <GitPullRequest className="size-4 shrink-0 text-green-600" aria-label="Open" />;
}

/** What a row's own buttons do to one of the viewer's pull requests, with their toasts. */
const MY_PULL_ACTIONS = {
  ready: { busy: "Marking ready for review:", done: "Marked ready for review:" },
  "update-branch": { busy: "Updating the branch of", done: "Updated the branch of" },
  "re-request-review": { busy: "Asking again for a review of", done: "Asked again for a review of" },
} as const;

/**
 * The buttons of one of the viewer's open pull requests (issue #106), each only when it applies:
 * mark a draft ready, update a branch behind its base (not one with conflicts, which GitHub cannot
 * update), and ask reviewers who requested changes to look again. One that worked stays hidden at
 * that head, since GitHub updates a branch later and the board learns of the change on its next poll.
 */
function MyPullActions({ slug, pull, behind }: { slug: string; pull: PullSummary; behind: number | null }) {
  const client = useQueryClient();
  const [done, setDone] = useState<Partial<Record<keyof typeof MY_PULL_ACTIONS, string>>>({});
  const open = (action: keyof typeof MY_PULL_ACTIONS) => done[action] !== pull.headSha;
  const act = useMutation({
    mutationFn: (action: keyof typeof MY_PULL_ACTIONS) =>
      tracked(
        () => post(`/api/pull/${action}`, { slug, number: pull.number, headSha: pull.headSha }),
        `${MY_PULL_ACTIONS[action].busy} #${pull.number}`,
        `${MY_PULL_ACTIONS[action].done} #${pull.number}`,
        { history: true },
      ),
    onSuccess: (_, action) => {
      setDone((was) => ({ ...was, [action]: pull.headSha }));
      void client.invalidateQueries({ queryKey: ["behind"] });
      void client.invalidateQueries({ queryKey: ["pull", slug.toLowerCase(), pull.number] });
      searchesChanged(client);
    },
  });
  const button = (action: keyof typeof MY_PULL_ACTIONS, icon: ReactNode, label: string, title: string) => (
    <Button
      variant="outline"
      size="xs"
      className="shrink-0"
      disabled={act.isPending}
      title={title}
      onClick={() => act.mutate(action)}
    >
      {icon} {label}
    </Button>
  );
  return (
    <>
      {pull.isDraft &&
        open("ready") &&
        button("ready", <GitPullRequest />, "Ready for review", "Mark it ready for review")}
      {!pull.isDraft &&
        behind !== null &&
        behind > 0 &&
        pull.mergeable !== "CONFLICTING" &&
        pull.headSha &&
        open("update-branch") &&
        button(
          "update-branch",
          <RefreshCw />,
          "Update branch",
          `Merge ${pull.baseRef} into its branch on GitHub, as GitHub's own button does`,
        )}
      {/* GitHub keeps the decision until a new review; once a review is asked for again, there is nobody left to ask */}
      {pull.reviewDecision === "CHANGES_REQUESTED" &&
        pull.reviewRequested.length === 0 &&
        open("re-request-review") &&
        button(
          "re-request-review",
          <UserRoundPlus />,
          "Re-request review",
          "Ask those who requested changes or commented to review it again",
        )}
    </>
  );
}

/**
 * Auto-merge of an open pull request the board polls (ADR 0025): whether GitHub or redpaw will merge
 * it once its checks pass, and a button to set or stop it.
 */
function AutoMerge({ slug, pull, merge }: { slug: string; pull: PullSummary; merge: GreenMerge | undefined }) {
  const act = useGreenMergeAction();
  const rerunByDefault = useConfig()?.rerunFailedOnAutoMerge === true;
  const [confirming, setConfirming] = useState(false);
  const [rerunFailed, setRerunFailed] = useState(false);
  if (pull.autoMerge) {
    return (
      <Badge variant="outline" className="shrink-0 text-merged" title="GitHub merges it once its checks pass">
        <Timer /> auto-merge on
      </Badge>
    );
  }
  if (merge?.state === "waiting") {
    return (
      <span className="flex shrink-0 items-center gap-1">
        <Badge
          variant="outline"
          className="text-merged"
          title={`redpaw merges it once its checks pass, while a page is open. ${merge.note ?? "Waiting for its checks"}`}
        >
          <Timer /> merges when green
        </Badge>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={act.isPending}
          aria-label={`Stop #${pull.number} from merging when green`}
          title="Stop merging it when green"
          onClick={() => act.mutate({ slug, number: pull.number, headSha: merge.headSha, stop: true })}
        >
          <X />
        </Button>
      </span>
    );
  }
  // merged by redpaw, before the board's next read of the repo says so
  if (merge?.state === "merged" || pull.isDraft || pull.mergeable === "CONFLICTING" || !pull.headSha) return null;
  const headSha = pull.headSha;
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        className="shrink-0"
        disabled={act.isPending}
        title={
          merge?.state === "stopped"
            ? `Stopped: ${merge.note ?? ""}. Set it again to merge once its checks pass`
            : "Merge it once its checks pass: GitHub's auto-merge where branch protection waits for them, otherwise redpaw, while a page is open"
        }
        onClick={() => {
          setRerunFailed(rerunByDefault);
          setConfirming(true);
        }}
      >
        <Timer /> Auto-merge
      </Button>
      {/* the head shown when asked is the one set to merge, so a newer push is not merged unseen */}
      <ConfirmDialog
        open={confirming}
        title={`Merge pull request #${pull.number} once its checks pass?`}
        description={`"${pull.title}" (${pull.headRef} into ${pull.baseRef} in ${slug}) is merged with no further question once its checks pass: by GitHub's auto-merge where branch protection waits for them, otherwise by redpaw while a redpaw page is open. You can turn it off until then.`}
        confirmLabel="Turn on auto-merge"
        disabled={act.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          act.mutate({ slug, number: pull.number, headSha, rerunFailed });
        }}
      >
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={rerunFailed} onChange={(event) => setRerunFailed(event.target.checked)} />
          Rerun failed GitHub Actions workflows for this commit
        </label>
      </ConfirmDialog>
    </>
  );
}

/**
 * Pull requests of a browser. An open one the board polls (in `board`) also shows its checks and
 * review decision, which GitHub search does not give.
 */
function PullList({ pulls, now, board }: { pulls: FoundPull[]; now: number; board: Map<string, PullSummary> }) {
  const mergeWhenGreen = useConfig()?.mergeWhenGreen === true;
  const greenMerges = useGreenMerges();
  const viewer = useViewer()?.toLowerCase();
  // the viewer's own open pull requests the board polls get what they wait on and actions (issue #106)
  const polledOf = (pull: FoundPull) =>
    pull.state === "open" ? board.get(`${pull.slug.toLowerCase()}#${pull.number}`) : undefined;
  const isMine = (polled: PullSummary | undefined): polled is PullSummary =>
    Boolean(polled && viewer && polled.author?.toLowerCase() === viewer);
  const behind = usePullsBehind(
    pulls.flatMap((pull) => {
      const polled = polledOf(pull);
      return isMine(polled) ? [{ slug: pull.slug, number: pull.number, headSha: polled.headSha }] : [];
    }),
  );
  return (
    <List>
      {pulls.map((pull) => {
        const polled = polledOf(pull);
        const mine = isMine(polled);
        const key = greenMergeKey(pull.slug, pull.number);
        const merging = greenMerges.get(key)?.state === "waiting";
        const nudges = polled && mine ? pullNudges(polled, behind[key] ?? null, now, merging) : [];
        const trail = polled && (mine || mergeWhenGreen) && (
          <span className="mr-3 flex shrink-0 items-center gap-1">
            {mine && <MyPullActions slug={pull.slug} pull={polled} behind={behind[key] ?? null} />}
            {mergeWhenGreen && <AutoMerge slug={pull.slug} pull={polled} merge={greenMerges.get(key)} />}
          </span>
        );
        return (
          <Item key={pull.url} href={pullHref(pull.slug, pull.number)} github={pull.url} trail={trail}>
            <PullStateIcon pull={pull} />
            {polled && <CheckIcon state={polled.checks} />}
            <Lines
              title={pull.title}
              detail={`${pull.slug} #${pull.number} by ${pull.author ?? "unknown"}, ${polled && mine && polled.createdAt ? `opened ${ago(polled.createdAt, now)} ago, ` : ""}updated ${ago(pull.updatedAt, now)} ago${polled?.reviewDecision ? `, ${REVIEW_LABEL[polled.reviewDecision]}` : ""}`}
            />
            {nudges.map((nudge) => (
              <Badge
                key={nudge.text}
                variant="outline"
                className={cn("shrink-0", nudge.tone === "warn" ? "text-warn" : "text-muted-foreground")}
                title={nudge.detail}
              >
                {nudge.text}
              </Badge>
            ))}
            {pull.isDraft && pull.state === "open" && <Badge variant="outline">draft</Badge>}
            {pull.state === "open" && <MergeBadge mergeable={pull.mergeable} isDraft={pull.isDraft} />}
            <Labels labels={pull.labels} />
          </Item>
        );
      })}
    </List>
  );
}
