/** The lists behind the board's attention, local work, reviews, issues and pull requests views. */

import { type InfiniteData, type UseInfiniteQueryResult, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock,
  AtSign,
  BellDot,
  BookmarkPlus,
  Check,
  CircleCheck,
  CircleDot,
  Eye,
  FolderGit2,
  FunnelX,
  GitBranch,
  GitCommit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  type LucideIcon,
  RefreshCw,
  Search,
  Timer,
  Undo2,
  UserCheck,
  UserRoundPlus,
  X,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import type { Attention, AttentionScope, RepoRow } from "../../shared/board.ts";
import {
  canCommit,
  commitManyLabel,
  findRow,
  hasLocalWork,
  isUnseen,
  namesOf,
  pullNudges,
} from "../../shared/board.ts";
import { isGreenUpdate } from "../../shared/depUpdates.ts";
import {
  isPutAway,
  QUEUE_ACTIONS,
  type QueueAction,
  type QueueItem,
  scopeQueue,
  snoozeTimes,
} from "../../shared/nextUp.ts";
import { groupPullQueue, PULL_QUEUE_GROUPS } from "../../shared/pullQueue.ts";
import {
  type AttentionFilter,
  type FoundIssue,
  type FoundPull,
  type GreenMerge,
  INBOX_REASONS,
  type InboxReason,
  ISSUE_PAGE_SIZE,
  ISSUE_STATES,
  LOGIN_FILTER,
  PULL_STATES,
  type PullFilters,
  type PullSummary,
  type QueueMark,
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
  useMarkQueue,
  useMarkSeen,
  usePullSearch,
  usePullsBehind,
  useSaveConfig,
  useViewer,
} from "../api.ts";
import { useListPlace } from "../listPlace.ts";
import { localResults } from "../localSearch.ts";
import { issueHref, pullHref, repoHref, type SearchTab, setHashQuery, TAB_LABEL, useHashQuery } from "../route.ts";
import { currentRowItem, currentRowUrl, leaveRow } from "../rowNav.ts";
import { ISSUE_NUMBER, searchesChanged } from "../searchCache.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { FilterBox } from "./FilterBox.tsx";
import { ErrorText } from "./form.tsx";
import { IssueBulkBar } from "./IssueBulkBar.tsx";
import { OverlapBadge, sideName } from "./Overlaps.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { PullMergeBar } from "./PullMergeBar.tsx";
import {
  activeFilters,
  type FilterChange,
  FilterChips,
  FilterPopover,
  FiltersPopover,
  MineToggles,
  SortMenu,
  TOOLBAR_TEXT,
  TOUCH,
} from "./SearchFilterBar.tsx";
import { SuggestBox } from "./SuggestBox.tsx";
import { CheckIcon, MergeBadge, PullStateIcon, REVIEW_LABEL, StackBadge, WorkChips } from "./status.tsx";
import { UpdatePullBranch } from "./UpdatePullBranch.tsx";

function List({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  useListPlace(list);
  return (
    <section className="min-w-0 space-y-2">
      {title && (
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-2">
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {aside}
        </div>
      )}
      <ul ref={list} className="@container/list divide-y overflow-hidden rounded-lg border bg-card">
        {children}
      </ul>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border bg-card px-4 py-6 text-sm text-muted-foreground">{children}</p>;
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
    <li className={cn("flex items-center", trail && "max-sm:flex-wrap")}>
      {lead}
      <a
        href={href}
        data-row={github ?? ""}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-accent/60 sm:px-4"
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
      <span className="block leading-snug max-sm:line-clamp-2 max-sm:wrap-anywhere sm:truncate">{title}</span>
      <span className="mt-0.5 block text-xs text-muted-foreground max-sm:line-clamp-2 max-sm:wrap-anywhere sm:truncate">
        {detail}
      </span>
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
 * The Next up queue: what waits for the viewer, most pressing first, each with what to do about it
 * (ADR 0032). An item is put away as done until it changes, or snoozed until a time, from its row
 * or with the keyboard. Filters narrow it to some repos, reasons or unseen items, and can be saved.
 */
export function AttentionTab({
  queue,
  rows,
  seen,
  marks,
  inboxError,
  leftOut,
  now,
}: {
  queue: QueueItem[];
  rows: RepoRow[];
  seen: Record<string, string>;
  /** Items marked done or snoozed. */
  marks: Record<string, QueueMark>;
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
  const inScope = scopeQueue(queue, scope, seen);
  const [shown, away] = [
    inScope.filter((item) => !isPutAway(item, marks, now)),
    inScope.filter((item) => isPutAway(item, marks, now)),
  ];
  const [showAway, setShowAway] = useState(false);
  const saved = config?.attentionFilters ?? [];
  const saveFilters = (attentionFilters: AttentionFilter[]) => {
    if (config) saveConfig({ ...config, attentionFilters });
  };
  const unseen = shown.flatMap(({ inbox }) => (inbox && isUnseen(inbox, seen) ? [inbox] : []));
  const markQueue = useMarkQueue();
  /** Put an item away: done, or snoozed until a time. The next row takes the focus. */
  const putAway = (item: QueueItem, until: Date | null) => {
    leaveRow(item.id);
    markQueue(item.id, { version: item.version, until: until?.toISOString() ?? null });
    if (!until && item.inbox) markSeen([item.inbox]);
  };
  /** The item whose snooze menu is open. */
  const [snoozing, setSnoozing] = useState<string | null>(null);
  const current = () => shown.find((item) => item.id === currentRowItem());
  useShortcut("queueDone", () => {
    const item = current();
    if (item) putAway(item, null);
  });
  useShortcut("queueSnooze", () => setSnoozing(current()?.id ?? null));
  const toggleReason = (reason: InboxReason) =>
    setScope({
      ...scope,
      reasons: scope.reasons.includes(reason) ? scope.reasons.filter((r) => r !== reason) : [...scope.reasons, reason],
    });
  return (
    <div className="@container/toolbar space-y-5">
      {/* one row, as in SearchBrowser; the toggles and Save filter move to a second when the saved filters need the room */}
      <fieldset className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <legend className="sr-only">Attention filters</legend>
        <div className="flex w-full min-w-0 items-center gap-2 @min-[36rem]/toolbar:w-auto">
          <RepoPicker rows={rows} chosen={scope.repos} onChange={(repos) => setScope({ ...scope, repos })} />
          <Segmented
            label="Saved filters"
            className="min-w-0"
            value={
              sameScope(scope, EVERYTHING) ? EVERYTHING_NAME : saved.find((filter) => sameScope(scope, filter))?.name
            }
            options={[
              { value: EVERYTHING_NAME, label: "Everything" },
              ...saved.map((filter) => ({
                value: filter.name,
                label: <span className="max-w-40 truncate">{filter.name}</span>,
                title: filter.name,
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
        </div>
        <div className="flex w-full items-center gap-x-1.5 @min-[36rem]/toolbar:w-auto @min-[36rem]/toolbar:grow @min-[36rem]/toolbar:gap-x-3">
          <fieldset className="flex shrink-0 gap-1">
            <legend className="sr-only">Show</legend>
            {(Object.keys(INBOX_REASONS) as InboxReason[]).map((reason) => {
              const Icon = REASON_ICON[reason];
              return (
                <Button
                  key={reason}
                  type="button"
                  size="control"
                  variant="toggle"
                  aria-pressed={scope.reasons.includes(reason)}
                  title={INBOX_REASONS[reason]}
                  onClick={() => toggleReason(reason)}
                >
                  <Icon aria-hidden />
                  <span className={TOOLBAR_TEXT}>{INBOX_REASONS[reason]}</span>
                </Button>
              );
            })}
            <Button
              type="button"
              size="control"
              variant="toggle"
              aria-pressed={scope.unseen}
              title="Unseen only"
              onClick={() => setScope({ ...scope, unseen: !scope.unseen })}
            >
              <BellDot aria-hidden />
              <span className={TOOLBAR_TEXT}>Unseen only</span>
            </Button>
          </fieldset>
          {!sameScope(scope, EVERYTHING) && !saved.some((filter) => sameScope(scope, filter)) && (
            <SaveFilter
              taken={saved.map((filter) => filter.name)}
              onSave={(name) => saveFilters([...saved, { name, ...scope }])}
            />
          )}
        </div>
      </fieldset>
      {shown.length === 0 ? (
        <Empty>{sameScope(scope, EVERYTHING) ? "Nothing needs you right now" : "No items match these filters"}</Empty>
      ) : (
        <List
          title="Next up"
          aside={
            unseen.length > 0 && (
              <Button type="button" size="sm" variant="ghost" className={TOUCH} onClick={() => markSeen(unseen)}>
                <Check aria-hidden /> Mark {unseen.length} seen
              </Button>
            )
          }
        >
          {shown.map((item) => (
            <QueueRow
              key={item.id}
              item={item}
              isNew={item.inbox !== null && isUnseen(item.inbox, seen)}
              now={now}
              onOpen={() => item.inbox && markSeen([item.inbox])}
              actions={
                <>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className={ROW_BUTTON}
                    aria-label={`Mark ${itemName(item)} done`}
                    title={`Done, until it changes${config ? shortcutHint(config.shortcuts.queueDone) : ""}`}
                    onClick={() => putAway(item, null)}
                  >
                    <Check />
                  </Button>
                  <SnoozeMenu
                    item={item}
                    hint={config ? shortcutHint(config.shortcuts.queueSnooze) : ""}
                    open={snoozing === item.id}
                    onOpenChange={(open) => setSnoozing(open ? item.id : null)}
                    onSnooze={(until) => putAway(item, until)}
                  />
                </>
              }
            />
          ))}
        </List>
      )}
      {away.length > 0 && (
        <div className="space-y-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn("text-muted-foreground", TOUCH)}
            aria-expanded={showAway}
            onClick={() => setShowAway(!showAway)}
          >
            {showAway ? "Hide" : "Show"} {away.length} done or snoozed
          </Button>
          {showAway && (
            <List>
              {away.map((item) => {
                const until = marks[item.id]?.until;
                return (
                  <QueueRow
                    key={item.id}
                    item={item}
                    isNew={false}
                    now={now}
                    note={until ? `back ${new Date(until).toLocaleString([], SNOOZED_UNTIL)}` : "done"}
                    actions={
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={cn("mr-2", TOUCH)}
                        aria-label={`Bring back ${itemName(item)}`}
                        onClick={() => markQueue(item.id, null)}
                      >
                        <Undo2 aria-hidden /> Bring back
                      </Button>
                    }
                  />
                );
              })}
            </List>
          )}
        </div>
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

/** The viewer's authored and requested PRs for the active repository group. */
export function PullQueueTab({ rows, now }: { rows: RepoRow[]; now: number }) {
  const viewer = useViewer();
  const merges = useGreenMerges();
  const repos = rows.flatMap(({ remote }) => (remote && !remote.isArchived ? [remote.slug] : [])).sort();
  const filters: PullFilters = { repos, state: "open", text: "", label: "", assignee: "", author: "" };
  const authored = usePullSearch({ ...filters, author: "@me" }, viewer !== null, true);
  const reviews = usePullSearch({ ...filters, text: "user-review-requested:@me" }, viewer !== null, true);
  if (!viewer) return <Empty>Sign in to GitHub to see your pull request queue.</Empty>;
  if (repos.length === 0) return <Empty>No GitHub repositories in this group.</Empty>;

  const ownPages = authored.data?.pages ?? [];
  const reviewPages = reviews.data?.pages ?? [];
  const pages = [...ownPages, ...reviewPages];
  const groups = groupPullQueue(
    ownPages.flatMap((page) => page.items),
    reviewPages.flatMap((page) => page.items),
    merges,
  );
  const busy = authored.isFetching || reviews.isFetching;
  const lastRead = Math.min(...pages.map((page) => page.readAt ?? now));
  const stale = pages.length > 0 && (now - lastRead > 5 * 60_000 || authored.isRefetchError || reviews.isRefetchError);
  const partial = pages.some((page) => page.incomplete || page.total > 1000);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            void authored.refetch();
            void reviews.refetch();
          }}
        >
          <RefreshCw aria-hidden /> Refresh PR queue
        </Button>
        {pages.length > 0 && (
          <p className={cn("text-xs", stale ? "text-warn" : "text-muted-foreground")} aria-live="polite">
            {stale ? "Some results may be stale. " : ""}Oldest results read {ago(new Date(lastRead).toISOString(), now)}{" "}
            ago.
          </p>
        )}
      </div>
      {authored.error && <ErrorText error={`Could not read your PRs. ${authored.error.message}`} />}
      {reviews.error && <ErrorText error={`Could not read review requests. ${reviews.error.message}`} />}
      {partial && (
        <p className="text-xs text-warn">
          GitHub returned partial results. Choose a smaller repo group to narrow the search.
        </p>
      )}
      {pages.length === 0 && busy && <ListLoading label="Reading pull requests" />}
      {groups.size === 0 && pages.length > 0 && !authored.isLoading && !reviews.isLoading && (
        <Empty>No open pull requests or review requests found in these results.</Empty>
      )}
      {(Object.keys(PULL_QUEUE_GROUPS) as (keyof typeof PULL_QUEUE_GROUPS)[]).map((group) => {
        const entries = groups.get(group);
        if (!entries) return null;
        return (
          <List key={group} title={`${PULL_QUEUE_GROUPS[group]} (${entries.length})`}>
            {entries.map(({ pull, reason }) => (
              <Item
                key={pull.url}
                github={pull.url}
                href={pullHref(
                  pull.slug,
                  pull.number,
                  group === "review" ? "files" : group === "checks" ? "checks" : undefined,
                )}
              >
                <PullStateIcon state={pull.state} isDraft={pull.isDraft} />
                <Lines title={pull.title} detail={`${pull.slug} #${pull.number} · ${reason}`} />
              </Item>
            ))}
          </List>
        );
      })}
      {(authored.hasNextPage || reviews.hasNextPage) && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (authored.hasNextPage) void authored.fetchNextPage();
            if (reviews.hasNextPage) void reviews.fetchNextPage();
          }}
        >
          {authored.isFetchingNextPage || reviews.isFetchingNextPage ? "Loading more…" : "Load more pull requests"}
        </Button>
      )}
    </div>
  );
}

const ROW_BUTTON = "mr-1 size-8 text-muted-foreground pointer-coarse:size-11";
const SNOOZED_UNTIL: Intl.DateTimeFormatOptions = { weekday: "short", hour: "2-digit", minute: "2-digit" };
const QUEUE_ICON: Record<QueueItem["kind"], LucideIcon> = {
  repo: FolderGit2,
  pull: GitPullRequest,
  issue: CircleDot,
  worktree: GitBranch,
};
/** The actions that stand out: something is broken, or only a click away. */
const ACTION_TONE: Partial<Record<QueueAction, string>> = {
  "fix-main": "text-bad",
  "fix-pull": "text-bad",
  resolve: "text-bad",
  merge: "text-ok",
};

/** What a queue item is called: "Org/App #12", or the repo and branch. */
function itemName({ row, kind, number, title }: QueueItem): string {
  const repo = `${row.owner}/${row.name}`;
  return number !== null ? `${repo} #${number}` : kind === "worktree" ? `${title} in ${repo}` : repo;
}

/** The page of this app where a queue item is dealt with. */
function itemHref({ row, kind, number, url }: QueueItem): string {
  if (kind === "repo") return repoHref(row.key, { tab: "actions" });
  if (kind === "worktree") return repoHref(row.key, { tab: "worktrees" });
  const slug = row.remote?.slug;
  if (!slug || number === null) return url;
  return kind === "pull" ? pullHref(slug, number) : issueHref(slug, number);
}

/**
 * One queue item: what to do, then a link to where to do it. A dot marks an inbox item that changed
 * since it was last seen; opening it marks it seen.
 */
function QueueRow({
  item,
  isNew,
  now,
  note,
  onOpen,
  actions,
}: {
  item: QueueItem;
  isNew: boolean;
  now: number;
  /** Said instead of the reasons, such as when a snoozed item comes back. */
  note?: string;
  onOpen?: () => void;
  actions: ReactNode;
}) {
  const Icon = QUEUE_ICON[item.kind];
  const overlap = item.action === "collision";
  const detail = [
    item.kind === "repo" ? item.row.remote?.defaultBranch : itemName(item),
    ...(overlap
      ? item.overlaps.map(({ with: other, files }) => `conflicts with ${sideName(other)} in ${files.join(" and ")}`)
      : [item.author && `by ${item.author}`, item.updatedAt && `updated ${ago(item.updatedAt, now)} ago`]),
  ].filter(Boolean);
  return (
    <li className="flex items-center hover:bg-accent/60 focus-within:bg-accent/60">
      <a
        href={itemHref(item)}
        data-row={item.url}
        data-item={item.id}
        onClick={onOpen}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-left text-sm sm:px-4"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", isNew && "bg-primary")}>
          {isNew && <span className="sr-only">Changed since you last saw it</span>}
        </span>
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col gap-y-1 @min-[36rem]/list:flex-row @min-[36rem]/list:items-center @min-[36rem]/list:gap-x-3">
          <span className={cn("shrink-0 text-xs font-medium @min-[36rem]/list:w-28", ACTION_TONE[item.action])}>
            {QUEUE_ACTIONS[item.action]}
          </span>
          <Lines
            title={<span className={cn(isNew && "font-medium")}>{item.title}</span>}
            detail={<span title={overlap ? detail.join("\n") : undefined}>{detail.join(", ")}</span>}
          />
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground @min-[36rem]/list:max-w-1/2">
            {!overlap && <OverlapBadge overlaps={item.overlaps} />}
            {note ?? item.inbox?.reasons.map((reason) => <span key={reason}>{INBOX_REASONS[reason]}</span>)}
          </span>
        </span>
      </a>
      {actions}
    </li>
  );
}

/** The button that snoozes a queue item, with the times to pick from. Opened by its shortcut too. */
function SnoozeMenu({
  item,
  hint,
  open,
  onOpenChange,
  onSnooze,
}: {
  item: QueueItem;
  hint: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (until: Date) => void;
}) {
  const chosen = useRef<Date | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <Button
          ref={trigger}
          type="button"
          size="icon-xs"
          variant="ghost"
          className={ROW_BUTTON}
          aria-label={`Snooze ${itemName(item)}`}
          title={`Snooze${hint}`}
        >
          <AlarmClock />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-50 min-w-48 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md"
          onCloseAutoFocus={(event) => {
            // back to the row, which the keyboard moves on from; the menu holds the focus until now
            event.preventDefault();
            trigger.current?.closest("li")?.querySelector<HTMLElement>("[data-row]")?.focus();
            if (chosen.current) onSnooze(chosen.current);
            chosen.current = null;
          }}
        >
          {snoozeTimes(new Date()).map(({ label, until }) => (
            <DropdownMenu.Item
              key={label}
              className="flex cursor-default items-center justify-between gap-4 rounded-md px-2 py-1.5 outline-none select-none data-highlighted:bg-muted"
              onSelect={() => {
                chosen.current = until;
              }}
            >
              {label}
              <span className="text-xs text-muted-foreground">{until.toLocaleString([], SNOOZED_UNTIL)}</span>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** The slugs of `chosen` that are not a GitHub repo among `rows`, whatever their case. */
export function reposNotShown(chosen: string[], rows: RepoRow[]): string[] {
  const shown = new Set(rows.flatMap((row) => (row.remote ? namesOf(row) : [])));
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
  const isPicked = (row: RepoRow) => namesOf(row).some((name) => picked.has(name));
  const without = (names: string[]) => chosen.filter((slug) => !names.includes(slug.toLowerCase()));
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
              <input
                type="checkbox"
                checked={isPicked(row)}
                onChange={() =>
                  onChange(isPicked(row) ? without(namesOf(row)) : [...chosen, row.remote?.slug ?? row.key])
                }
              />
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
            <input type="checkbox" checked onChange={() => onChange(without([slug.toLowerCase()]))} />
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
      className="ml-auto flex min-w-32 flex-1 items-center gap-1 @min-[36rem]/toolbar:flex-none"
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
        className={cn("flex-1 @min-[36rem]/toolbar:w-32 @min-[36rem]/toolbar:flex-none", TOUCH)}
        title={problem ?? undefined}
      />
      <Button type="submit" size="control" variant="outline" title="Save filter" disabled={!clean || problem !== null}>
        <BookmarkPlus aria-hidden />
        <span className={TOOLBAR_TEXT}>Save filter</span>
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
          <StackBadge stack={pull.stack} />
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

/** The shortcut of each state filter. */
const STATE_SHORTCUT = {
  open: "listOpen",
  merged: "listMerged",
  closed: "listClosed",
  all: "listAll",
} as const satisfies Record<(typeof PULL_STATES)[number], ShortcutAction>;

/** The icon of each state filter of a browser, drawn as in its list, or in the text colour when chosen; "all" has none. */
const STATE_ICON: Record<SearchTab, Partial<Record<string, ReactNode>>> = {
  issues: {
    open: <CircleDot aria-hidden className="size-3 shrink-0 text-ok in-aria-pressed:text-current" />,
    closed: <CircleCheck aria-hidden className="size-3 shrink-0 text-merged in-aria-pressed:text-current" />,
  },
  pulls: {
    open: <GitPullRequest aria-hidden className="size-3 shrink-0 text-ok in-aria-pressed:text-current" />,
    merged: <GitMerge aria-hidden className="size-3 shrink-0 text-merged in-aria-pressed:text-current" />,
    closed: <GitPullRequestClosed aria-hidden className="size-3 shrink-0 text-bad in-aria-pressed:text-current" />,
  },
};

/** Hides the text of a state, leaving its icon, in a narrow toolbar. */
const STATE_TEXT = "@max-[44rem]/toolbar:sr-only";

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

/** The slug of the repo `repo` names (in any case, or as before a rename) among `rows`, or null when it is not on the board. */
function chosenRepo(repo: string | null, rows: RepoRow[]): string | null {
  return findRow(rows, repo)?.remote?.slug ?? null;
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

/**
 * Pull requests of the repos on the board, open, merged or closed, searched as the Issues tab
 * searches issues. Ticked open ones can be merged together (ADR 0033).
 */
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
  // repos whose default branch has checks, so a head without any is still waiting for them
  const withChecks = useMemo(
    () =>
      new Set(
        rows.flatMap(({ remote }) =>
          remote && remote.defaultBranchChecks !== null ? [remote.slug.toLowerCase()] : [],
        ),
      ),
    [rows],
  );
  /** Whether a row is a green dependency update, by the board's newer read of it where it has one. */
  const isGreen = (pull: FoundPull) => {
    const slug = pull.slug.toLowerCase();
    const { isDraft, mergeable, checks } = board.get(`${slug}#${pull.number}`) ?? pull;
    return isGreenUpdate({ ...pull, isDraft, mergeable, checks }, withChecks.has(slug));
  };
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
      list={(pulls, ticks) => <PullList pulls={pulls} now={now} board={board} ticks={ticks} />}
      bulk={(selected, clear) => <PullMergeBar selected={selected} onClear={clear} />}
      tickable={(pull) => pull.state === "open"}
      preset={{
        label: (count) => `Select ${count} green dependency ${count === 1 ? "update" : "updates"}`,
        match: isGreen,
      }}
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
  tickable = () => true,
  preset,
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
  /** Whether an item can be ticked; every one can when left out. */
  tickable?: (item: Item) => boolean;
  /** A button that ticks the items that match, shown while there are any. */
  preset?: { label: (count: number) => string; match: (item: Item) => boolean };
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
  // signed out there is nothing to filter; the issues have no merged state, so its key does nothing there
  const showState = (name: (typeof PULL_STATES)[number]) => {
    const state = states.find((other) => other === name);
    if (state) set({ state } as Partial<SearchFields<State>>);
  };
  const toggleMine = (field: "author" | "assignee") =>
    set({ [field]: fields[field].trim() === "@me" ? "" : "@me" } as Partial<SearchFields<State>>);
  useShortcut(signedIn ? "listOpen" : null, () => showState("open"));
  useShortcut(signedIn ? "listMerged" : null, () => showState("merged"));
  useShortcut(signedIn ? "listClosed" : null, () => showState("closed"));
  useShortcut(signedIn ? "listAll" : null, () => showState("all"));
  useShortcut(signedIn ? "listCreated" : null, () => toggleMine("author"));
  useShortcut(signedIn ? "listAssigned" : null, () => toggleMine("assignee"));
  const shortcuts = useConfig()?.shortcuts;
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
  const choices = bulk ? items.filter(tickable) : [];
  const presets = preset ? choices.filter(preset.match) : [];
  const selected = choices.filter((item) => ticked.has(item.url));
  const setTicked = (urls: Set<string>, last: string | null) => setTick({ key: filtersKey, urls, last });
  const ticks: Ticks | undefined =
    choices.length === 0
      ? undefined
      : {
          has: (url) => ticked.has(url),
          toggle: (url, run) => {
            const on = !ticked.has(url);
            const next = new Set(ticked);
            const from =
              tick.key === filtersKey && tick.last ? choices.findIndex((item) => item.url === tick.last) : -1;
            const to = choices.findIndex((item) => item.url === url);
            if (to < 0) return;
            const span = run && from >= 0 ? choices.slice(Math.min(from, to), Math.max(from, to) + 1) : [{ url }];
            for (const item of span) on ? next.add(item.url) : next.delete(item.url);
            setTicked(next, url);
          },
        };
  ticksNow.current = ticks;
  return (
    <section aria-label={TAB_LABEL[tab]} className="space-y-2">
      {/* one row: as it narrows, first the toggles and the sort lose their text, then the states; a phone gets two */}
      <div className="@container/toolbar">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2 @min-[36rem]/toolbar:flex-nowrap @min-[36rem]/toolbar:gap-x-3">
          <div className="flex w-full min-w-0 items-center gap-2 @min-[36rem]/toolbar:w-74 @min-[36rem]/toolbar:shrink">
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
              className="w-auto min-w-0 flex-1 sm:w-auto"
              shortcut={fixedRepo ? "repoFilter" : "filter"}
            />
          </div>
          <Segmented
            label="State"
            className="shrink-0"
            value={fields.state}
            options={states.map((state) => ({
              value: state,
              title: `Show ${state === "all" ? "any state" : state}${shortcutHint(shortcuts?.[STATE_SHORTCUT[state as keyof typeof STATE_SHORTCUT]] ?? [])}`,
              label: (
                <>
                  {STATE_ICON[tab][state]}
                  <span className={state in STATE_ICON[tab] ? STATE_TEXT : undefined}>
                    {STATE_LABEL[state as keyof typeof STATE_LABEL]}
                  </span>
                </>
              ),
            }))}
            onChange={(state) => set({ state } as Partial<SearchFields<State>>)}
          />
          <MineToggles fields={fields} shortcuts={shortcuts} onChange={change} />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <SortMenu sort={fields.sort ?? SEARCH_SORTS[0]} onChange={(sort) => change({ sort })} />
            {aside}
          </div>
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
      {choices.length > 0 && !search.isPending && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <TickAll
            count={choices.length}
            ticked={selected.length}
            onChange={(all) => setTicked(all ? new Set(choices.map((item) => item.url)) : new Set(), null)}
          />
          {preset && presets.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={presets.every((item) => ticked.has(item.url))}
              onClick={() => setTicked(new Set([...ticked, ...presets.map((item) => item.url)]), null)}
            >
              {preset.label(presets.length)}
            </Button>
          )}
        </div>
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

/** The tick box of one row; with shift it ticks the run from the last one ticked. */
function TickBox({ item, ticks }: { item: Pick<FoundIssue, "slug" | "number" | "url">; ticks: Ticks }) {
  return (
    <input
      type="checkbox"
      className="ml-3 size-4 shrink-0 accent-primary"
      aria-label={`Select ${item.slug}#${item.number}`}
      checked={ticks.has(item.url)}
      onChange={(event) => ticks.toggle(item.url, (event.nativeEvent as MouseEvent).shiftKey)}
    />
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
          lead={ticks && <TickBox item={issue} ticks={ticks} />}
        >
          {issue.state === "open" ? (
            <CircleDot className="size-4 shrink-0 text-ok" aria-label="Open" />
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

/** What a row's own buttons do to one of the viewer's pull requests, with their toasts. */
const MY_PULL_ACTIONS = {
  ready: { busy: "Marking ready for review:", done: "Marked ready for review:" },
  "re-request-review": { busy: "Asking again for a review of", done: "Asked again for a review of" },
} as const;

/**
 * The buttons of one of the viewer's open pull requests (issue #106), each only when it applies.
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
      <UpdatePullBranch
        key={`${pull.baseRef}:${pull.headSha}`}
        slug={slug}
        pull={pull}
        behind={behind}
        disabled={act.isPending}
        size="xs"
      />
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
          setRerunFailed(rerunByDefault && pull.checks === "FAILURE");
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
 * Pull requests of a browser. An open one the board polls (in `board`) also shows its review
 * decision, which is not read for the others. With `ticks`, open ones have a tick box.
 */
function PullList({
  pulls,
  now,
  board,
  ticks,
}: {
  pulls: FoundPull[];
  now: number;
  board: Map<string, PullSummary>;
  ticks?: Ticks;
}) {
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
      return isMine(polled) ? [{ ...polled, slug: pull.slug }] : [];
    }),
  );
  return (
    <List>
      {pulls.map((pull) => {
        const polled = polledOf(pull);
        const mine = isMine(polled);
        const checks = polled ? polled.checks : pull.state === "open" ? pull.checks : undefined;
        const key = greenMergeKey(pull.slug, pull.number);
        const merging = greenMerges.get(key)?.state === "waiting";
        const nudges = polled && mine ? pullNudges(polled, behind[key] ?? null, now, merging) : [];
        const trail = polled && (mine || mergeWhenGreen) && (
          <span className="flex shrink-0 flex-wrap items-center gap-1 max-sm:w-full max-sm:px-3 max-sm:pb-2 sm:mr-3">
            {mine && <MyPullActions slug={pull.slug} pull={polled} behind={behind[key] ?? null} />}
            {mergeWhenGreen && <AutoMerge slug={pull.slug} pull={polled} merge={greenMerges.get(key)} />}
          </span>
        );
        return (
          <Item
            key={pull.url}
            href={pullHref(pull.slug, pull.number)}
            github={pull.url}
            trail={trail}
            lead={
              ticks &&
              (pull.state === "open" ? (
                <TickBox item={pull} ticks={ticks} />
              ) : (
                <span className="ml-3 size-4 shrink-0" aria-hidden />
              ))
            }
          >
            <PullStateIcon state={pull.state} isDraft={pull.isDraft} />
            {checks !== undefined && <CheckIcon state={checks} />}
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
            <StackBadge stack={(polled ?? pull).stack} />
            {pull.isDraft && pull.state === "open" && <Badge variant="outline">draft</Badge>}
            {pull.state === "open" && <MergeBadge mergeable={pull.mergeable} isDraft={pull.isDraft} />}
            <Labels labels={pull.labels} />
          </Item>
        );
      })}
    </List>
  );
}
