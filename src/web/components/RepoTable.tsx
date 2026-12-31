/**
 * One row per repo, sortable by any column. Sorted by name it is split by owner, or by the user's
 * repo groups; sorted by anything else it is one list. Collapses to two lines per repo at phone width.
 */

import { useIsMutating, useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, CircleDot, EyeOff, GitPullRequest, Lock } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import { cn } from "@/lib/utils";
import { localTotals, type RepoRow } from "../../shared/board.ts";
import { inGroup } from "../../shared/groups.ts";
import { HEALTH_LABEL, healthRank, healthSummary } from "../../shared/health.ts";
import type { CheckState, RepoGroup, RepoHealth } from "../../shared/types.ts";
import { ago, post, useHealth, useNow } from "../api.ts";
import { repoHref, setHashQuery, useHashQuery } from "../route.ts";
import { tracked } from "../toast.ts";
import { ChecksLink, HealthIcon, LocalSummary, StaleMark } from "./status.tsx";
import { Button } from "./ui/button.tsx";

export type SortKey = "name" | "local" | "ci" | "pulls" | "issues" | "health" | "commit";
export interface Sort {
  key: SortKey;
  /** Largest, worst or newest first. */
  descending: boolean;
}

const SORT_KEYS: readonly SortKey[] = ["name", "local", "ci", "pulls", "issues", "health", "commit"];

/** The direction a column sorts in when first picked: names A to Z, everything else largest first. */
function firstDescending(key: SortKey): boolean {
  return key !== "name";
}

/**
 * The sort the address of the Repositories tab asks for: the column in `sort` (name when missing or
 * unknown), in its first direction unless `dir` says otherwise.
 */
export function sortOfQuery(query: URLSearchParams): Sort {
  const key = SORT_KEYS.find((name) => name === query.get("sort")) ?? "name";
  const dir = query.get("dir");
  return { key, descending: dir === "desc" ? true : dir === "asc" ? false : firstDescending(key) };
}

/** The names of the Repositories tab's address that hold `sort`; the default sort leaves them out. */
export function queryOfSort(sort: Sort): Record<string, string | undefined> {
  return {
    sort: sort.key === "name" ? undefined : sort.key,
    dir: sort.descending === firstDescending(sort.key) ? undefined : sort.descending ? "desc" : "asc",
  };
}

/** Failing first when sorted descending; repos without checks count as least interesting. */
const CHECK_RANK: Record<NonNullable<CheckState>, number> = {
  ERROR: 4,
  FAILURE: 4,
  PENDING: 3,
  EXPECTED: 3,
  SUCCESS: 1,
};

/** The value a row is sorted by for a column; null sorts last whichever the direction. */
function sortValue(row: RepoRow, key: SortKey, health?: Map<string, RepoHealth>): number | string | null {
  switch (key) {
    case "name":
      return `${row.owner}/${row.name}`.toLowerCase();
    case "local": {
      if (!row.local) return null;
      const totals = localTotals(row.local);
      return totals.changed + totals.untracked + totals.ahead;
    }
    case "ci":
      return row.remote?.defaultBranchChecks ? CHECK_RANK[row.remote.defaultBranchChecks] : null;
    case "pulls":
      return row.remote ? row.remote.pullCount : null;
    case "issues":
      return row.remote ? row.remote.issueCount : null;
    case "health":
      return healthRank(healthSummary(health?.get(row.key)));
    case "commit":
      return row.local?.lastCommit ? Date.parse(row.local.lastCommit.date) : null;
  }
}

/** Rows in the order of a sort, ties broken by name. Does not change the input. */
export function sortRows(rows: RepoRow[], sort: Sort, health?: Map<string, RepoHealth>): RepoRow[] {
  const byName = (a: RepoRow, b: RepoRow) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name);
  return rows.toSorted((a, b) => {
    const left = sortValue(a, sort.key, health);
    const right = sortValue(b, sort.key, health);
    if (left === null || right === null) return left === right ? byName(a, b) : left === null ? 1 : -1;
    const order = typeof left === "string" ? left.localeCompare(right as string) : left - (right as number);
    return (sort.descending ? -order : order) || byName(a, b);
  });
}

/** The heading of the section of repos in no group. */
export const NO_GROUP = "Not in a group";

/**
 * Sorted rows split into titled sections: by owner, or by group when `groups` has any, a repo in
 * several groups in each of them, then the repos in none. Empty groups are left out.
 */
export function sectionsOf(
  sorted: RepoRow[],
  groups: readonly RepoGroup[],
): { id: string; title: string; rows: RepoRow[] }[] {
  if (groups.length === 0) {
    return [...Map.groupBy(sorted, (row) => row.owner)].map(([owner, rows]) => ({ id: owner, title: owner, rows }));
  }
  const sections = groups.map((group) => ({
    id: `group:${group.name}`,
    title: group.name,
    rows: sorted.filter((row) => inGroup(group, row.key)),
  }));
  const rest = sorted.filter((row) => !groups.some((group) => inGroup(group, row.key)));
  return [...sections, { id: "none", title: NO_GROUP, rows: rest }].filter((section) => section.rows.length > 0);
}

// name | local state | CI + counts | health | last commit
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.5fr)_7.5rem_3rem_4rem]";

/** The worst health outcome of a repo and how many checks warn or fail; a dash when none applies. */
function HealthCell({ health, compact, className }: { health?: RepoHealth; compact?: boolean; className?: string }) {
  const { worst, issues } = healthSummary(health);
  const unavailable = health?.results.filter((result) => result.status === "unavailable") ?? [];
  const incomplete = Boolean(health?.error || health?.stale || unavailable.length);
  const status = incomplete && (worst === null || worst === "pass") ? "unavailable" : worst;
  if (!status) {
    if (compact) return null;
    return <span className={cn("justify-center text-xs text-muted-foreground", className)}>-</span>;
  }
  const label =
    [
      ...[...issues, ...unavailable].map((result) => `${HEALTH_LABEL[result.id]}: ${result.message}`),
      health?.error,
      health?.stale,
    ]
      .filter(Boolean)
      .join("\n") || "Health: every applicable check passes";
  return (
    <span title={label} className={cn("inline-flex items-center justify-center gap-1 text-xs tabular-nums", className)}>
      <HealthIcon status={status} label={label} />
      {!compact && issues.length > 0 && issues.length}
    </span>
  );
}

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

/** Time since `iso` on the shared clock, so only this label re-renders as time passes, not its row. */
function Age({ iso }: { iso: string }) {
  return ago(iso, useNow());
}

function PullButton({
  path,
  branch,
  repo,
  diverged,
}: {
  path: string;
  branch: string;
  repo: string;
  diverged: boolean;
}) {
  const name = `${branch} in ${repo}`;
  const mutationKey = ["repo-row-pull", path];
  // A repo can appear in more than one group. Every copy of the row shows the pending pull.
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const pull = useMutation({
    mutationKey,
    mutationFn: () =>
      tracked(() => post("/api/git/pull", { path, expectedBranch: branch }), `Pulling ${name}`, `Pulled ${name}`, {
        history: true,
      }),
  });
  const label = pending ? "Pulling" : "Pull";
  return (
    <span className="flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="pointer-coarse:h-11"
        aria-label={`${label} ${name}`}
        disabled={pending || diverged}
        onClick={() => pull.mutate()}
      >
        <ArrowDown /> {label}
      </Button>
      {diverged && (
        <span
          className="text-right text-xs text-muted-foreground"
          title="Both the local branch and its upstream have new commits"
        >
          Branch has diverged
        </span>
      )}
    </span>
  );
}

/** Memoised: a row re-renders only when its own data changes, as the board keeps unchanged rows (`reuseRows`). */
const Row = memo(function Row({
  row,
  hidden,
  withOwner,
  health,
}: {
  row: RepoRow;
  hidden: boolean;
  withOwner: boolean;
  health?: RepoHealth;
}) {
  const main = row.local?.worktrees.find((worktree) => worktree.isMain) ?? row.local?.worktrees[0];
  const pullBranch = main?.upstream && main.behind > 0 && !main.error && !row.local?.error ? main.branch : null;
  return (
    <li className={cn(COLUMNS, "hover:bg-accent/60 focus-within:bg-accent/60")}>
      <a
        href={repoHref(row.key)}
        data-row={row.remote?.url ?? ""}
        className="col-span-full row-start-1 row-end-3 grid min-h-11 grid-cols-subgrid grid-rows-subgrid items-center py-2.5 md:row-end-2"
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={cn("truncate text-sm font-medium", hidden && "text-muted-foreground")}>
            {withOwner && <span className="font-normal text-muted-foreground">{row.owner}/</span>}
            {row.name}
          </span>
          {row.remote?.isPrivate && (
            <Lock className="size-3 shrink-0 self-center text-muted-foreground" aria-label="Private" />
          )}
          {hidden && <EyeOff className="size-3 shrink-0 self-center text-muted-foreground" aria-label="Hidden" />}
          {main && (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {main.branch ?? `detached ${main.head ?? ""}`}
            </span>
          )}
        </span>
        <span className={cn("order-3 col-span-2 md:order-none md:col-span-1", pullBranch && "pr-24")}>
          {row.local ? (
            <LocalSummary local={row.local} />
          ) : (
            <span className="text-xs text-muted-foreground">not cloned</span>
          )}
        </span>
        <span className="flex items-center justify-end gap-2">
          <HealthCell health={health} compact className="md:hidden" />
          {row.remote ? (
            <>
              {row.remote.stale && <StaleMark reason={row.remote.stale} />}
              <ChecksLink repoKey={row.key} state={row.remote.defaultBranchChecks} />
              <Count icon={GitPullRequest} value={row.remote.pullCount} label="open pull requests" />
              <Count icon={CircleDot} value={row.remote.issueCount} label="open issues" />
            </>
          ) : (
            <span className="text-xs text-muted-foreground">{row.local?.slug ? "loading" : "local only"}</span>
          )}
        </span>
        <HealthCell health={health} className="hidden md:flex" />
        <span
          className="hidden text-right text-xs text-muted-foreground md:block"
          title={row.local?.lastCommit?.subject}
        >
          {row.local?.lastCommit ? <Age iso={row.local.lastCommit.date} /> : ""}
        </span>
      </a>
      {main && pullBranch && (
        // Share the Local cell with the row link without nesting a button inside a link.
        <span className="z-10 col-start-1 col-end-3 row-start-2 w-20 justify-self-end py-2 md:col-start-2 md:row-start-1">
          <PullButton path={main.path} branch={pullBranch} repo={row.name} diverged={main.ahead > 0} />
        </span>
      )}
    </li>
  );
});

/** A column heading that sorts by its column, and flips the direction when clicked again. */
function SortButton({
  sort,
  column,
  label,
  onSort,
  className,
  children,
}: {
  sort: Sort;
  column: SortKey;
  label: string;
  onSort: (sort: Sort) => void;
  className?: string;
  children: ReactNode;
}) {
  const active = sort.key === column;
  const Arrow = sort.descending ? ArrowDown : ArrowUp;
  return (
    <button
      type="button"
      title={`Sort by ${label}`}
      aria-label={`Sort by ${label}`}
      aria-pressed={active}
      onClick={() => onSort({ key: column, descending: active ? !sort.descending : firstDescending(column) })}
      className={cn("inline-flex items-center gap-0.5 hover:text-foreground", active && "text-foreground", className)}
    >
      {children}
      {active && <Arrow className="size-3" />}
    </button>
  );
}

/**
 * The repo table. Memoised, as are its rows: the board re-renders as time passes and on every update
 * from the server, while the table needs to only when its rows or the hidden set change.
 */
export const RepoTable = memo(function RepoTable({
  rows,
  hidden,
  groups = [],
}: {
  rows: RepoRow[];
  hidden: ReadonlySet<string>;
  /** The user's repo groups, for sections by group when the address asks for them (`by=group`). */
  groups?: readonly RepoGroup[];
}) {
  // in the address, as the tab's filter is, so back and reload keep it
  const query = useHashQuery();
  const { key, descending } = sortOfQuery(query);
  const byGroup = query.get("by") === "group" && groups.length > 0;
  // by its parts, as the sort is read afresh from the address on each render
  const sort = useMemo(() => ({ key, descending }), [key, descending]);
  const setSort = (next: Sort) => setHashQuery(queryOfSort(next));
  const { health, error } = useHealth();
  const grouped = sort.key === "name";
  const sections = useMemo(() => {
    const sorted = sortRows(rows, sort, health);
    return sort.key === "name" ? sectionsOf(sorted, byGroup ? groups : []) : [{ id: "", title: "", rows: sorted }];
  }, [rows, sort, health, byGroup, groups]);
  const heading = { sort, onSort: setSort };
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      {error && (
        <p className="border-b px-3 py-1.5 text-xs text-bad">Health checks could not be read: {error.message}</p>
      )}
      <div className={cn(COLUMNS, "hidden border-b py-2.5 text-xs font-medium text-muted-foreground md:grid")}>
        <SortButton {...heading} column="name" label="name">
          Repository
        </SortButton>
        <SortButton {...heading} column="local" label="uncommitted and unpushed work">
          Local
        </SortButton>
        <span className="flex items-center justify-end gap-2">
          <SortButton {...heading} column="ci" label="checks" className="justify-center">
            CI
          </SortButton>
          <SortButton {...heading} column="pulls" label="open pull requests" className="w-9">
            <GitPullRequest className="size-3.5" />
          </SortButton>
          <SortButton {...heading} column="issues" label="open issues" className="w-9">
            <CircleDot className="size-3.5" />
          </SortButton>
        </span>
        <SortButton {...heading} column="health" label="health checks" className="justify-center">
          Health
        </SortButton>
        <SortButton {...heading} column="commit" label="last commit" className="justify-end">
          Commit
        </SortButton>
      </div>
      {sections.map((section) => (
        <section key={section.id}>
          {grouped && (
            <h2 className="flex items-center gap-2 border-b bg-muted/55 px-3 py-2 text-xs font-semibold text-foreground">
              {section.title}{" "}
              <span className="font-normal text-muted-foreground tabular-nums">{section.rows.length}</span>
            </h2>
          )}
          <ul className="divide-y border-b last:border-b-0">
            {section.rows.map((row) => (
              <Row
                key={row.key}
                row={row}
                hidden={hidden.has(row.key)}
                withOwner={!grouped || byGroup}
                health={health?.get(row.key)}
              />
            ))}
          </ul>
        </section>
      ))}
      {rows.length === 0 && <p className="p-4 text-sm text-muted-foreground">No repositories match</p>}
    </div>
  );
});
