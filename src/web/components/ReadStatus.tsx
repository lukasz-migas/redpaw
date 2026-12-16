import { cn } from "@/lib/utils";
import { ago } from "../api.ts";

/** When the displayed data was read and whether it is being refreshed or could not be refreshed. */
export function ReadStatus({
  label,
  at,
  now,
  refreshing,
  cached,
  error,
}: {
  label: string;
  at?: string | null;
  now: number;
  refreshing?: boolean;
  cached?: boolean;
  error?: unknown;
}) {
  const reason = error instanceof Error ? error.message : error ? String(error) : undefined;
  return (
    <span className="text-xs text-muted-foreground" title={reason ?? (at ? new Date(at).toLocaleString() : undefined)}>
      {label} ·{" "}
      {at ? <time dateTime={at}>read {ago(at, now)} ago</time> : cached ? "read time unknown" : "no successful read"}
      {(cached || (at && reason)) && <span className="text-warn"> · cached</span>}
      {(refreshing || reason) && (
        <span className={cn(!refreshing && "text-bad")}>
          {refreshing ? " · refreshing" : " · read failed"}
          {!refreshing && reason && <span className="sr-only">. {reason}</span>}
        </span>
      )}
    </span>
  );
}
