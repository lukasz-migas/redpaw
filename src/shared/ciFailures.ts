import { isFailing, type RepoRow } from "./board.ts";
import { type CommitFailures, failedRun } from "./ci.ts";
import type { FoundPull, PinState, RunSummary } from "./types.ts";

interface Reason {
  label: string;
  stale: boolean;
}

interface CommitFailureSource {
  slug: string;
  sha: string;
  fallback: string;
  reasons: Reason[];
}

interface CommitFailureRead {
  data?: CommitFailures;
  error?: Error | null;
}

/** A failure to open and the board signals that led to it. */
export interface CiFailure {
  key: string;
  slug: string;
  title: string;
  url: string;
  runId?: number;
  jobId?: number;
  reasons: Reason[];
  warning?: string;
}

/** The failing commits of the default branches and the viewer's open PRs in the supplied group. */
export function commitFailureSources(
  rows: RepoRow[],
  viewer: string | null,
  morePulls: readonly FoundPull[] = [],
  searchStale = false,
): Map<string, CommitFailureSource> {
  const sources = new Map<string, CommitFailureSource>();
  const me = viewer?.toLowerCase();
  for (const { remote } of rows) {
    if (!remote || remote.error) continue;
    const { slug, defaultBranch, defaultBranchSha, defaultBranchChecks } = remote;
    const add = (sha: string, reason: string, fallback: string, stale = Boolean(remote.stale)) => {
      const key = `${slug.toLowerCase()}@${sha || fallback}`;
      const detail = { label: reason, stale };
      const previous = sources.get(key);
      if (previous) previous.reasons.push(detail);
      else sources.set(key, { slug, sha, fallback, reasons: [detail] });
    };
    if (isFailing(defaultBranchChecks)) {
      add(
        defaultBranchSha ?? "",
        defaultBranch ? `Default branch (${defaultBranch})` : "Default branch",
        defaultBranchSha ? `${remote.url}/commit/${defaultBranchSha}/checks` : `${remote.url}/actions`,
      );
    }
    for (const pull of remote.pulls) {
      if (me && pull.author?.toLowerCase() === me && isFailing(pull.checks)) {
        add(pull.headSha, `Your PR #${pull.number}`, `${pull.url}/checks`);
      }
    }
    if (me && remote.pullCount > remote.pulls.length) {
      const known = new Set(remote.pulls.map((pull) => pull.number));
      for (const pull of morePulls) {
        if (
          pull.slug.toLowerCase() === slug.toLowerCase() &&
          !known.has(pull.number) &&
          pull.state === "open" &&
          pull.author?.toLowerCase() === me &&
          isFailing(pull.checks ?? null)
        ) {
          add(pull.queue?.headSha ?? "", `Your PR #${pull.number}`, `${pull.url}/checks`, searchStale);
        }
      }
    }
  }
  return sources;
}

function actionsTarget(slug: string, url: string | null): { runId: number; jobId?: number } | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+))?(?:[/?#]|$)/i.exec(
    url ?? "",
  );
  if (match?.[1]?.toLowerCase() !== slug.toLowerCase()) return null;
  const runId = Number(match[2]);
  const jobId = Number(match[3]);
  return Number.isSafeInteger(runId) && runId > 0
    ? { runId, ...(Number.isSafeInteger(jobId) && jobId > 0 ? { jobId } : {}) }
    : null;
}

/** Combine current pin and commit failures, grouping Actions entries by repository and run. */
export function ciFailures(
  sources: Map<string, CommitFailureSource>,
  reads: Map<string, CommitFailureRead>,
  pins: PinState[],
): CiFailure[] {
  const results = new Map<string, CiFailure>();
  const currentPins = new Map<string, RunSummary>();
  const runKey = (slug: string, id: number) => `${slug.toLowerCase()}#${id}`;
  const add = (entry: CiFailure) => {
    const previous = results.get(entry.key);
    if (!previous) {
      results.set(entry.key, { ...entry, reasons: [...entry.reasons] });
      return;
    }
    for (const reason of entry.reasons) {
      if (!previous.reasons.some((item) => item.label === reason.label)) previous.reasons.push(reason);
    }
    if (!previous.jobId && entry.jobId) {
      previous.jobId = entry.jobId;
      previous.url = entry.url;
    }
    previous.warning ??= entry.warning;
  };
  for (const { pin, runs, error } of pins) {
    const run = runs[0];
    if (!run) continue;
    const key = runKey(pin.slug, run.id);
    if (!error) currentPins.set(key, run);
    const job = run.jobs?.find(failedRun);
    if (!job && !failedRun(run)) continue;
    add({
      key,
      slug: pin.slug,
      title: pin.workflowName || run.title,
      url: job?.url ?? run.url,
      runId: run.id,
      jobId: job?.id,
      reasons: [{ label: `Pinned workflow (${pin.workflowName} on ${pin.branch})`, stale: Boolean(error) }],
    });
  }
  for (const [sourceKey, source] of sources) {
    const { slug, fallback, reasons } = source;
    const read = reads.get(sourceKey);
    const checks = read?.data?.checks ?? [];
    const warning = read?.error ? `Could not refresh checks. ${read.error.message}` : read?.data?.warning;
    if (!checks.length) {
      add({
        key: sourceKey,
        slug,
        title: "Failing checks",
        url: fallback,
        reasons,
        warning: warning ?? (read?.data ? "No failed check details were returned." : undefined),
      });
      continue;
    }
    for (const check of checks) {
      const url = check.url && /^https?:\/\//i.test(check.url) ? check.url : fallback;
      const target = actionsTarget(slug, url);
      const key = target ? runKey(slug, target.runId) : `${sourceKey}:${check.url ?? check.name}`;
      const current = currentPins.get(key);
      // A pin can show that the same run was restarted or passed before its commit rollup refreshed.
      if (current && !failedRun(current) && !current.jobs?.some(failedRun)) continue;
      add({ key, slug, title: check.name, url, reasons, warning, ...target });
    }
  }
  return [...results.values()].sort((a, b) => a.slug.localeCompare(b.slug) || a.title.localeCompare(b.title));
}
