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
import { ECOSYSTEM_IDS, ECOSYSTEMS, HEALTH_LABEL } from "../../shared/health.ts";
import type { HealthResult, RemoteRepo, RepoHealth } from "../../shared/types.ts";
import { post } from "../api.ts";
import { tracked } from "../toast.ts";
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

const STATUS_LABEL = { pass: "passes", warn: "warning", fail: "fails", "n/a": "does not apply" } as const;

/** Every health check of one repo with its outcome, message and GitHub link; or why there are none. */
export function RepoHealthPanel({
  health,
  error,
  hidden,
  remote,
}: {
  health: RepoHealth | undefined;
  /** Why the checks of the board could not be read. */
  error: Error | null;
  hidden: boolean;
  /** The repo on GitHub, for the one setting a check can turn on; null when it is not there. */
  remote: RemoteRepo | null;
}) {
  if (hidden) return <p className="text-sm text-muted-foreground">Hidden repositories are not checked.</p>;
  if (health?.error) return <p className="text-sm text-bad">The default branch could not be read: {health.error}</p>;
  if (!health && error) return <p className="text-sm text-bad">Health checks could not be read: {error.message}</p>;
  if (!health) return <p className="text-sm text-muted-foreground">Reading the health checks...</p>;
  return (
    <Section title="Health of the default branch">
      {health.fromHead && (
        <p className="text-xs text-warn">Read from HEAD: the clone has no copy of origin's default branch.</p>
      )}
      <p className="text-xs text-muted-foreground">{recognised(health)}</p>
      {health.results.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No health check is turned on for this repository. Checks are in Settings, Health.
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {health.results.map((result) => (
            <li key={result.id} className="flex items-start gap-2 px-3 py-2">
              <HealthIcon
                status={result.status}
                label={`${HEALTH_LABEL[result.id]} ${STATUS_LABEL[result.status]}`}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm">{HEALTH_LABEL[result.id]}</div>
                <div className="text-xs break-words text-muted-foreground">{result.message}</div>
              </div>
              <TurnOn result={result} remote={remote} />
              {result.url && (
                <a
                  href={result.url}
                  target="_blank"
                  rel="noreferrer"
                  title="Open on GitHub"
                  aria-label={`Open ${HEALTH_LABEL[result.id]} on GitHub`}
                  className="mt-0.5 text-muted-foreground hover:text-foreground"
                >
                  <ExternalLink className="size-3.5" />
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {health.sha && (
        <p className="text-xs text-muted-foreground">
          At {health.sha.slice(0, 7)}, as last fetched. Checks and thresholds are in Settings, Health.
        </p>
      )}
    </Section>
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
