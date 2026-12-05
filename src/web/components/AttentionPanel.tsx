/** The "needs attention" lists. A list with nothing in it is not rendered at all. */

import { CircleX, FolderGit2, GitPullRequest, type LucideIcon, MessageSquareDot, UserCheck } from "lucide-react";
import type { ReactNode } from "react";
import type { Attention, RepoRow } from "../../shared/board.ts";
import { ago } from "../api.ts";
import { pullHref } from "../route.ts";
import { CheckIcon, LocalSummary } from "./status.tsx";

function List({
  icon: Icon,
  title,
  count,
  children,
}: {
  icon: LucideIcon;
  title: string;
  count: number;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section className="rounded-lg border bg-card">
      <h3 className="flex items-center gap-1.5 border-b px-3 py-2 text-sm font-medium">
        <Icon className="size-3.5 text-muted-foreground" />
        {title}
        <span className="ml-auto rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">
          {count}
        </span>
      </h3>
      <ul className="max-h-64 divide-y overflow-y-auto">{children}</ul>
    </section>
  );
}

const ITEM = "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted/50";

/** A list entry that leads to GitHub in a new tab, or to a page of this app in the same one. */
function Link({ href, children }: { href: string; children: ReactNode }) {
  const external = !href.startsWith("#");
  return (
    <li>
      <a href={href} className={ITEM} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
        {children}
      </a>
    </li>
  );
}

function pullLink(row: RepoRow, number: number, fallback: string): string {
  return row.remote ? pullHref(row.remote.slug, number) : fallback;
}

function Repo({ row }: { row: RepoRow }) {
  return <span className="shrink-0 text-xs text-muted-foreground">{row.name}</span>;
}

export function AttentionPanel({
  attention,
  now,
  onOpenRepo,
}: {
  attention: Attention;
  now: number;
  onOpenRepo: (key: string) => void;
}) {
  const total =
    attention.failingCi.length +
    attention.reviewRequested.length +
    attention.myPulls.length +
    attention.assignedIssues.length +
    attention.localWork.length;

  return (
    <section aria-labelledby="attention-heading">
      <h2 id="attention-heading" className="mb-2 text-sm font-medium text-muted-foreground">
        Needs attention
      </h2>
      {total === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
          Nothing needs you right now.
        </p>
      ) : (
        <div className="grid items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
          <List icon={CircleX} title="Failing on default branch" count={attention.failingCi.length}>
            {attention.failingCi.map((row) => (
              <li key={row.key}>
                <button type="button" className={ITEM} onClick={() => onOpenRepo(row.key)}>
                  <CheckIcon state={row.remote?.defaultBranchChecks ?? null} />
                  <span className="truncate">{row.name}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{row.remote?.defaultBranch}</span>
                </button>
              </li>
            ))}
          </List>

          <List icon={UserCheck} title="Review requested" count={attention.reviewRequested.length}>
            {attention.reviewRequested.map(({ row, pull }) => (
              <Link key={pull.url} href={pullLink(row, pull.number, pull.url)}>
                <CheckIcon state={pull.checks} />
                <span className="truncate">{pull.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{pull.author}</span>
                <Repo row={row} />
              </Link>
            ))}
          </List>

          <List icon={GitPullRequest} title="Your pull requests" count={attention.myPulls.length}>
            {attention.myPulls.map(({ row, pull, reason }) => (
              <Link key={pull.url} href={pullLink(row, pull.number, pull.url)}>
                <CheckIcon state={pull.checks} />
                <span className="truncate">{pull.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{reason}</span>
                <Repo row={row} />
              </Link>
            ))}
          </List>

          <List icon={MessageSquareDot} title="Issues assigned to you" count={attention.assignedIssues.length}>
            {attention.assignedIssues.map(({ row, issue }) => (
              <Link key={issue.url} href={issue.url}>
                <span className="truncate">{issue.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {ago(issue.updatedAt, now)}
                </span>
                <Repo row={row} />
              </Link>
            ))}
          </List>

          <List icon={FolderGit2} title="Uncommitted or unpushed" count={attention.localWork.length}>
            {attention.localWork.map((row) => (
              <li key={row.key}>
                <button type="button" className={ITEM} onClick={() => onOpenRepo(row.key)}>
                  <span className="truncate">{row.name}</span>
                  <span className="ml-auto shrink-0">{row.local && <LocalSummary local={row.local} />}</span>
                </button>
              </li>
            ))}
          </List>
        </div>
      )}
    </section>
  );
}
