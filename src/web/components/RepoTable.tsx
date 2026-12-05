/** One row per repo, grouped by owner. Collapses to two lines per repo at phone width. */

import { CircleDot, EyeOff, GitPullRequest, Lock } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import { ago } from "../api.ts";
import { CheckIcon, LocalSummary } from "./status.tsx";

// name | local state | CI + counts | last commit
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.5fr)_7.5rem_4rem]";

function Count({ icon: Icon, value, label }: { icon: typeof CircleDot; value: number; label: string }) {
  return (
    <span
      title={`${value} ${label}`}
      className={cn(
        "inline-flex w-9 items-center gap-1 text-xs tabular-nums",
        value === 0 ? "text-muted-foreground/40" : "text-foreground",
      )}
    >
      <Icon className="size-3.5" aria-label={label} />
      {value}
    </span>
  );
}

function Row({ row, hidden, now, onOpen }: { row: RepoRow; hidden: boolean; now: number; onOpen: () => void }) {
  const main = row.local?.worktrees.find((worktree) => worktree.isMain) ?? row.local?.worktrees[0];
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          COLUMNS,
          "w-full py-2 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted/50",
          hidden && "opacity-50",
        )}
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-medium">{row.name}</span>
          {row.remote?.isPrivate && <Lock className="size-3 shrink-0 self-center text-muted-foreground/60" aria-label="Private" />}
          {hidden && <EyeOff className="size-3 shrink-0 self-center text-muted-foreground/60" aria-label="Hidden" />}
          {main && (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {main.branch ?? `detached ${main.head ?? ""}`}
            </span>
          )}
        </span>
        <span className="order-3 col-span-2 md:order-none md:col-span-1">
          {row.local ? (
            <LocalSummary local={row.local} />
          ) : (
            <span className="text-xs text-muted-foreground/60">not cloned</span>
          )}
        </span>
        <span className="flex items-center justify-end gap-2">
          {row.remote ? (
            <>
              <CheckIcon state={row.remote.defaultBranchChecks} />
              <Count icon={GitPullRequest} value={row.remote.pullCount} label="open pull requests" />
              <Count icon={CircleDot} value={row.remote.issueCount} label="open issues" />
            </>
          ) : (
            <span className="text-xs text-muted-foreground/60">{row.local?.slug ? "loading" : "local only"}</span>
          )}
        </span>
        <span
          className="hidden text-right text-xs text-muted-foreground md:block"
          title={row.local?.lastCommit?.subject}
        >
          {row.local?.lastCommit ? ago(row.local.lastCommit.date, now) : ""}
        </span>
      </button>
    </li>
  );
}

export function RepoTable({
  rows,
  hidden,
  now,
  onOpenRepo,
}: {
  rows: RepoRow[];
  hidden: Set<string>;
  now: number;
  onOpenRepo: (key: string) => void;
}) {
  const groups = Map.groupBy(rows, (row) => row.owner);
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className={cn(COLUMNS, "hidden border-b py-1.5 text-xs text-muted-foreground md:grid")}>
        <span>Repository</span>
        <span>Local</span>
        <span className="text-right">CI, PRs, issues</span>
        <span className="text-right">Commit</span>
      </div>
      {[...groups].map(([owner, group]) => (
        <section key={owner}>
          <h3 className="border-b bg-muted/40 px-3 py-1 text-xs font-medium text-muted-foreground">
            {owner} <span className="text-muted-foreground/60">{group.length}</span>
          </h3>
          <ul className="divide-y border-b last:border-b-0">
            {group.map((row) => (
              <Row
                key={row.key}
                row={row}
                hidden={hidden.has(row.key)}
                now={now}
                onOpen={() => onOpenRepo(row.key)}
              />
            ))}
          </ul>
        </section>
      ))}
      {rows.length === 0 && <p className="p-4 text-sm text-muted-foreground">No repositories match.</p>}
    </div>
  );
}
