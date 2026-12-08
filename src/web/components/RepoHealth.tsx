/** The health checks of one repo (ADR 0022), each with its outcome and a link to GitHub. */

import { ExternalLink } from "lucide-react";
import { HEALTH_LABEL } from "../../shared/health.ts";
import type { RepoHealth } from "../../shared/types.ts";
import { Section } from "./Section.tsx";
import { HealthIcon } from "./status.tsx";

const STATUS_LABEL = { pass: "passes", warn: "warning", fail: "fails", "n/a": "does not apply" } as const;

/** Every health check of one repo with its outcome, message and GitHub link; or why there are none. */
export function RepoHealthPanel({
  health,
  error,
  hidden,
}: {
  health: RepoHealth | undefined;
  /** Why the checks of the board could not be read. */
  error: Error | null;
  hidden: boolean;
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
      {health.results.length === 0 ? (
        <p className="text-sm text-muted-foreground">Every health check is turned off in settings.</p>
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
          At {health.sha.slice(0, 7)}, as last fetched. Checks and thresholds are in Settings, Repositories.
        </p>
      )}
    </Section>
  );
}
