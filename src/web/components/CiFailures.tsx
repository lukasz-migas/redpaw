import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { findRow, type RepoRow } from "../../shared/board.ts";
import { ciFailures, commitFailureSources } from "../../shared/ciFailures.ts";
import type { PinState } from "../../shared/types.ts";
import { readCommitFailures, usePullSearch } from "../api.ts";
import { runHref } from "../route.ts";
import { ErrorText } from "./form.tsx";
import { GitHubLink } from "./GitHubLink.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { ToneIcon } from "./status.tsx";

/** The current failures of the repos shown on the board. */
export function CiFailures({
  rows,
  pins,
  viewer,
  remoteAt,
}: {
  rows: RepoRow[];
  pins: PinState[];
  viewer: string | null;
  remoteAt: string | null;
}) {
  // The overview caps its PR list. Use the PR queue's authored search only for repos with more open PRs.
  const extraRepos = rows.flatMap(({ remote }) =>
    remote && remote.pullCount > remote.pulls.length ? [remote.slug] : [],
  );
  const older = usePullSearch(
    { repos: extraRepos, state: "open", author: "@me", assignee: "", label: "", text: "" },
    viewer !== null,
    true,
  );
  const { refetch: refreshPulls, data: olderPulls, isRefetchError: searchStale } = older;
  const sources = useMemo(
    () =>
      commitFailureSources(
        rows,
        viewer,
        olderPulls?.pages.flatMap((page) => page.items),
        searchStale,
      ),
    [rows, viewer, olderPulls, searchStale],
  );
  const commits = [...sources].filter(([, { sha }]) => /^[0-9a-f]{40}$/.test(sha));
  const reads = useQueries({
    queries: commits.map(([key, { slug, sha }]) => ({
      queryKey: ["ci-failure-checks", key],
      queryFn: () => readCommitFailures(slug, sha),
      staleTime: 10_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
  });
  const client = useQueryClient();
  const readAt = useRef(remoteAt);
  useEffect(() => {
    if (readAt.current === remoteAt) return;
    readAt.current = remoteAt;
    void client.invalidateQueries({ queryKey: ["ci-failure-checks"] }, { cancelRefetch: false });
  }, [client, remoteAt]);

  const searchScope = viewer ? extraRepos.join(" ") : "";
  const oldestSearchRead = Math.min(...(olderPulls?.pages.map((page) => page.readAt ?? 0) ?? []));
  const boardReadAt = Date.parse(remoteAt ?? "");
  useEffect(() => {
    if (searchScope && oldestSearchRead < boardReadAt) void refreshPulls({ cancelRefetch: false });
  }, [boardReadAt, oldestSearchRead, refreshPulls, searchScope]);

  // a pin keeps the name its repo had when it was pinned; the failures go by the name GitHub gives it now
  const scopedPins = pins.flatMap((state) => {
    const row = findRow(rows, state.pin.slug);
    return row ? [{ ...state, pin: { ...state.pin, slug: row.remote?.slug ?? state.pin.slug } }] : [];
  });
  const failures = ciFailures(sources, new Map(commits.map(([key], index) => [key, reads[index] ?? {}])), scopedPins);
  const loading = reads.some((read) => read.isPending) || older.isLoading;
  const partial =
    rows.some(({ remote }) => remote && (remote.error || remote.stale)) || scopedPins.some((p) => p.error);
  const partialSearch = olderPulls?.pages.some(
    (page) =>
      page.incomplete ||
      page.total > 1000 ||
      page.items.some((pull) => pull.state === "open" && pull.checks === undefined),
  );
  return (
    <section aria-label="CI failures" className="space-y-2">
      {partial && <p className="text-xs text-warn">Some repository or pinned workflow data could be out of date.</p>}
      {older.error && <ErrorText error={`Could not read more of your PRs. ${older.error.message}`} />}
      {partialSearch && <p className="text-xs text-warn">GitHub returned partial results for your pull requests.</p>}
      {loading && <ListLoading label="Reading failed checks" />}
      {failures.length === 0 && !loading && (
        <p className="rounded-lg border bg-card px-4 py-6 text-sm text-muted-foreground">
          {older.hasNextPage || older.error || partialSearch || partial
            ? "No failures found in the results checked so far."
            : "No CI failures found."}
        </p>
      )}
      {failures.length > 0 && (
        <ul className="divide-y overflow-hidden rounded-lg border bg-card">
          {failures.map(({ key, slug, title, url, runId, jobId, reasons, warning }) => (
            <li key={key} className="flex items-center gap-2 px-3 py-2">
              <ToneIcon tone="bad" label="Failed" />
              <div className="min-w-0 flex-1">
                <a
                  href={runId ? runHref(slug, runId, jobId ?? true) : url}
                  target={runId ? undefined : "_blank"}
                  rel={runId ? undefined : "noreferrer"}
                  className="block truncate text-sm font-medium hover:underline"
                >
                  {title}
                </a>
                <p className="text-xs text-muted-foreground">
                  {slug} · {reasons.map(({ label, stale }) => (stale ? `${label} (last known)` : label)).join(" · ")}
                </p>
                {warning && <p className="text-xs text-warn">{warning}</p>}
              </div>
              {runId && <GitHubLink href={url} />}
            </li>
          ))}
        </ul>
      )}
      {older.hasNextPage && (
        <Button variant="outline" size="sm" disabled={older.isFetching} onClick={() => void older.fetchNextPage()}>
          {older.isFetchingNextPage ? "Loading more…" : "Check more of your PRs"}
        </Button>
      )}
    </section>
  );
}
