/** The health checks of one repo (ADR 0023), each with its outcome and a link to GitHub. */

import { useMutation } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { RepoRow } from "../../shared/board.ts";
import { ECOSYSTEM_IDS, ECOSYSTEMS, HEALTH_LABEL } from "../../shared/health.ts";
import { HEALTH_CHECKS, type HealthResult, type RemoteRepo, type RepoHealth } from "../../shared/types.ts";
import { openAtLine, post, useHealth, useHealthBranchRules } from "../api.ts";
import { repoHref, setHashQuery, useHashQuery } from "../route.ts";
import { errorMessage, showToast, tracked } from "../toast.ts";
import { ErrorText, SELECT } from "./form.tsx";
import { Section } from "./Section.tsx";
import { HealthIcon } from "./status.tsx";

/** What was recognised of the repo: its kinds of project, or what was looked for and not found. */
export function recognised({ ecosystems }: Pick<RepoHealth, "ecosystems">): string {
  if (ecosystems.length > 0) {
    return `Recognised as ${ecosystems.map((id) => ECOSYSTEMS[id].label).join(" and ")}. Checks for other languages are skipped.`;
  }
  const files = ECOSYSTEM_IDS.map((id) => ECOSYSTEMS[id].manifest).join(", ");
  return `No project type recognised (looked for ${files}), so the checks for a language are skipped.`;
}

const STATUS_LABEL = {
  pass: "passes",
  warn: "warning",
  fail: "fails",
  "n/a": "does not apply",
  unavailable: "unavailable",
} as const;

function Assessment({ health }: { health: RepoHealth }) {
  return (
    <div className="text-xs text-muted-foreground">
      {health.sha && (
        <p>
          {health.ref ?? "Commit"} · <code>{health.sha.slice(0, 7)}</code>
          {health.source === "github" ? " · GitHub" : health.fromHead ? " · local checkout" : " · as last fetched"}
        </p>
      )}
      {health.stale && <p className="text-warn">{health.stale}</p>}
    </div>
  );
}

/** Every health check of one repo with its outcome, message and GitHub link; or why there are none. */
export function RepoHealthPanel({
  health,
  error,
  updating,
  hidden,
  row,
  readOnly,
}: {
  health: RepoHealth | undefined;
  /** Why the checks of the board could not be read. */
  error: Error | null;
  updating: boolean;
  hidden: boolean;
  row: RepoRow;
  readOnly: boolean;
}) {
  if (hidden) return <p className="text-sm text-muted-foreground">Hidden repositories are not checked.</p>;
  return (
    <div className="space-y-5">
      <Section title="Health of the default branch">
        <ErrorText error={error} />
        {updating && health && (
          <p className="text-sm text-muted-foreground">Showing the previous assessment while health checks refresh.</p>
        )}
        {health ? (
          <>
            <Assessment health={health} />
            {health.error ? (
              <p className="text-sm text-bad">Default-branch contents unavailable. {health.error}</p>
            ) : (
              <>
                {health.sha && <p className="text-xs text-muted-foreground">{recognised(health)}</p>}
                {health.results.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No enabled health checks apply.</p>
                ) : (
                  <ul className="divide-y rounded-lg border">
                    {health.results.map((result) => (
                      <Finding key={result.id} {...{ result, row, health, readOnly }} />
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        ) : (
          !error && <p className="text-sm text-muted-foreground">Reading health checks…</p>
        )}
      </Section>
      {row.remote && <BranchRules remote={row.remote} />}
    </div>
  );
}

function BranchRules({ remote }: { remote: RemoteRepo }) {
  const { data, error } = useHealthBranchRules(remote.slug, remote.defaultBranch);
  return (
    <Section title="Default branch rulesets">
      {error ? (
        <p className="text-sm text-bad">Branch rules unavailable. {error.message}</p>
      ) : data ? (
        data.rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            GitHub reports no active rules from rulesets for {data.branch}.
          </p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {data.rules.map(({ type, source, rulesetId, checks, approvals }) => (
              <li key={`${source}:${rulesetId}:${type}`} className="px-3 py-2 text-sm">
                <span className="capitalize">{type.replaceAll("_", " ")}</span>
                <div className="text-xs text-muted-foreground">
                  {[source, checks?.join(", "), approvals === undefined ? "" : `${approvals} required approvals`]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </li>
            ))}
          </ul>
        )
      ) : (
        <p className="text-sm text-muted-foreground">Reading branch rules…</p>
      )}
    </Section>
  );
}

function Finding({
  result,
  row,
  health,
  readOnly,
  queue = false,
}: {
  result: HealthResult;
  row: RepoRow;
  health: RepoHealth;
  readOnly: boolean;
  queue?: boolean;
}) {
  const href = repoHref(row.key, { tab: "health" });
  const location = result.location;
  const checkout = row.local?.worktrees.find((tree) => tree.path === row.local?.path);
  const exactLine =
    checkout?.head && health.sha?.startsWith(checkout.head) && !checkout.changed && !checkout.conflicted;
  const path = row.local && !row.local.error && checkout && !checkout.error ? checkout.path : null;
  const openEditor = () => {
    if (path && location) {
      void openAtLine(path, location.file, exactLine ? (location.line ?? 1) : 1).catch((error: unknown) =>
        showToast("error", errorMessage(error)),
      );
    }
  };
  return (
    <li className="flex items-start gap-2 px-3 py-2">
      <HealthIcon status={result.status} label={STATUS_LABEL[result.status]} className="mt-0.5" />
      <div className="min-w-0 flex-1 space-y-1">
        {queue ? (
          <a href={href} className="text-sm font-medium hover:underline">
            {row.owner}/{row.name}
          </a>
        ) : (
          <p className="text-sm">{HEALTH_LABEL[result.id]}</p>
        )}
        <p className="text-xs break-words text-muted-foreground">{result.message}</p>
        {queue && <Assessment health={health} />}
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && <TurnOn result={result} remote={row.remote} />}
          {path && location && !readOnly && (
            <Button
              variant="outline"
              size="xs"
              onClick={openEditor}
              title={`Open ${location.file} in the current checkout`}
            >
              Open in editor
            </Button>
          )}
          {result.url && (
            <a
              href={result.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs underline"
            >
              {location ? (location.line ? `${location.file}:${location.line}` : location.file) : "Open on GitHub"}
              <ExternalLink className="size-3 shrink-0" />
            </a>
          )}
        </div>
      </div>
    </li>
  );
}

/** Findings by check for the repositories in the active board group. */
export function HealthRepairQueue({ rows, readOnly }: { rows: RepoRow[]; readOnly: boolean }) {
  const { health, error, updating } = useHealth();
  const selected = useHashQuery().get("healthSeverity");
  const severity = selected === "fail" || selected === "warn" || selected === "unavailable" ? selected : "all";
  const findings = rows.flatMap((row) => {
    const repo = health?.get(row.key);
    if (!repo) return [];
    return repo.results
      .filter(({ status }) => (severity === "all" ? status !== "pass" && status !== "n/a" : status === severity))
      .map((result) => ({ row, health: repo, result }));
  });
  const byCheck = Map.groupBy(findings, ({ result }) => result.id);
  const unavailable =
    health && (severity === "all" || severity === "unavailable")
      ? rows.flatMap((row) => {
          const repo = health.get(row.key);
          return repo?.error ? [{ row, health: repo }] : [];
        })
      : [];
  return (
    <section aria-label="Repository health repair queue" className="space-y-4">
      <label className="flex w-fit items-center gap-2 text-sm">
        Severity
        <select
          className={SELECT}
          value={severity}
          onChange={(event) =>
            setHashQuery({
              healthSeverity: event.target.value === "all" ? undefined : event.target.value,
            })
          }
        >
          <option value="all">All findings</option>
          <option value="fail">Failures</option>
          <option value="warn">Warnings</option>
          <option value="unavailable">Unavailable</option>
        </select>
      </label>
      <ErrorText error={error} />
      {updating && (
        <p className="text-sm text-muted-foreground">Showing the previous assessment while health checks refresh.</p>
      )}
      {!health && !error && <p className="text-sm text-muted-foreground">Reading health checks…</p>}
      {health && !updating && !error && !findings.length && !unavailable.length && (
        <p className="text-sm text-muted-foreground">No findings match this view.</p>
      )}
      {HEALTH_CHECKS.map((id) => {
        const items = byCheck.get(id);
        return (
          items && (
            <Section key={id} title={HEALTH_LABEL[id]}>
              <ul className="divide-y rounded-lg border">
                {items.map((item) => (
                  <Finding key={item.row.key} {...item} readOnly={readOnly} queue />
                ))}
              </ul>
            </Section>
          )
        );
      })}
      {unavailable.length > 0 && (
        <Section title="Default-branch contents unavailable">
          <ul className="divide-y rounded-lg border">
            {unavailable.map(({ row, health }) => (
              <li key={row.key} className="px-3 py-2">
                <a href={repoHref(row.key, { tab: "health" })} className="text-sm font-medium hover:underline">
                  {row.owner}/{row.name}
                </a>
                <p className="text-xs break-words text-muted-foreground">{health.error}</p>
                <Assessment health={health} />
              </li>
            ))}
          </ul>
        </Section>
      )}
    </section>
  );
}

/**
 * Turns on GitHub's deleting of merged branches (ADR 0026) for a repo whose `branch-cleanup` check
 * warns, when the viewer may change its settings, after a confirmation. The board reads the repo
 * again afterwards, and the check follows.
 */
function TurnOn({ result, remote }: { result: HealthResult; remote: RemoteRepo | null }) {
  const [confirming, setConfirming] = useState(false);
  const turnOn = useMutation({
    mutationFn: (slug: string) =>
      tracked(
        () => post("/api/repo/delete-merged-branches", { slug }),
        `Turning on deleting merged branches in ${slug}`,
        `GitHub now deletes merged branches in ${slug}`,
        { history: true },
      ),
  });
  if (result.id !== "branch-cleanup" || result.status !== "warn" || !remote?.viewerCanAdminister) return null;
  const busy = turnOn.isPending;
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        disabled={busy || turnOn.isSuccess}
        title="Turn on Automatically delete head branches in the repo's settings on GitHub"
        onClick={() => setConfirming(true)}
      >
        {busy ? "Turning on" : "Turn on"}
      </Button>
      <Dialog open={confirming} onOpenChange={(open) => !open && !busy && setConfirming(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete merged branches in {remote.slug}?</DialogTitle>
            <DialogDescription className="break-words">
              Turns on "Automatically delete head branches" in the repo's settings on GitHub. From then on GitHub
              deletes a pull request's branch once it is merged, for everyone who merges there, also from github.com and
              by auto-merge. Branches in forks are kept, and a deleted branch can be restored from its pull request. It
              can be turned off again in the repo's settings.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              disabled={busy}
              onClick={() => turnOn.mutate(remote.slug, { onSettled: () => setConfirming(false) })}
            >
              {busy ? "Turning on" : "Turn on"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
