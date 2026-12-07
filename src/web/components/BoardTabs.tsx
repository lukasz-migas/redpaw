/** The tab bar of the board and the list behind each "needs you" tab. */

import { CircleX, GitCommit, GitPullRequest, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Attention, RepoRow } from "../../shared/board.ts";
import { hasLocalWork } from "../../shared/board.ts";
import type { ShortcutAction } from "../../shared/types.ts";
import { ago, useConfig } from "../api.ts";
import { issueHref, pullHref, repoHref, TABS, type Tab, tabHref } from "../route.ts";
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

/** Links styled as tabs, each with the number of entries behind it when there is one. */
export function TabBar({ tab, counts }: { tab: Tab; counts: Partial<Record<Tab, number>> }) {
  const shortcuts = useConfig()?.shortcuts;
  return (
    <nav aria-label="Board" className="-mx-4 overflow-x-auto px-4">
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
                <span
                  className={cn(
                    "rounded-full px-1.5 text-xs tabular-nums",
                    (counts[name] ?? 0) > 0 && name !== "repos" && name !== "pins"
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground/60",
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
    return <Empty>Nothing needs you right now.</Empty>;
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
  if (rows.length === 0) return <Empty>Everything is committed and pushed.</Empty>;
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
  if (!signedIn) return <Empty>Sign in to GitHub to see review requests.</Empty>;
  if (reviews.length === 0) return <Empty>No reviews requested from you.</Empty>;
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

/** Open issues assigned to the viewer; each opens its page in the app. */
export function IssuesTab({
  issues,
  now,
  signedIn,
}: {
  issues: Attention["assignedIssues"];
  now: number;
  signedIn: boolean;
}) {
  if (!signedIn) return <Empty>Sign in to GitHub to see your issues.</Empty>;
  if (issues.length === 0) return <Empty>No open issues assigned to you.</Empty>;
  return (
    <List>
      {issues.map(({ row, issue }) => (
        <Item
          key={issue.url}
          href={issueHref(row.remote?.slug ?? `${row.owner}/${row.name}`, issue.number)}
          github={issue.url}
        >
          <Lines
            title={issue.title}
            detail={`${row.owner}/${row.name} #${issue.number}, updated ${ago(issue.updatedAt, now)} ago`}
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
