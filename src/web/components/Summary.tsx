/** An AI summary of a pull request or of a failed run, written on request and kept (ADR 0011). */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AI_PROVIDERS, type Summary } from "../../shared/types.ts";
import { ago, post, summaryQueryKey, useConfig, useSummary } from "../api.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { ErrorText } from "./form.tsx";
import { Markdown } from "./Markdown.tsx";
import { Section } from "./Section.tsx";

const SENT = {
  pull: "the title, description and diff of this pull request",
  run: "the failed steps and the end of the logs of this run",
} as const;

/**
 * Shows the summary made earlier for `subject`, and a button to write one. Renders nothing while
 * AI summaries are off in the settings.
 */
export function SummaryPanel({
  kind,
  slug,
  id,
  subject,
  now,
}: {
  kind: "pull" | "run";
  slug: string;
  /** Pull request number or run id. */
  id: number;
  /** What a summary is made from: the head commit, or "runId:attempt". A new one starts empty. */
  subject: string;
  now: number;
}) {
  const client = useQueryClient();
  const config = useConfig();
  const enabled = config !== undefined && config.summaryAi.provider !== "none";
  const saved = useSummary(kind, slug, subject, enabled);
  const write = useMutation({
    mutationFn: () => post<{ summary: Summary }>("/api/summary", { kind, slug, id }),
    onSuccess: (data) => client.setQueryData(summaryQueryKey(kind, slug, subject), data),
  });
  useShortcut("explainFailure", () => {
    if (kind === "run" && enabled && !write.isPending) write.mutate();
  });
  if (!config || !enabled) return null;

  const summary = saved.data?.summary ?? null;
  const provider = AI_PROVIDERS[config.summaryAi.provider];
  return (
    <Section
      title="AI summary"
      aside={
        <Button
          variant="ghost"
          size="xs"
          disabled={write.isPending}
          title={`Sends ${SENT[kind]} to ${provider}${kind === "run" ? shortcutHint(config.shortcuts.explainFailure) : ""}`}
          onClick={() => write.mutate()}
        >
          <Sparkles /> {write.isPending ? "Writing" : summary ? "Write again" : "Summarise"}
        </Button>
      }
    >
      {write.isPending && <p className="text-sm text-muted-foreground">Asking {provider}. This can take a minute.</p>}
      <ErrorText error={write.error} className="text-sm" />
      {summary ? (
        <div className="space-y-1 rounded-lg border bg-card px-3 py-2">
          {/* pictures stay links: text made from untrusted input must not make the browser load an address */}
          <Markdown text={summary.text} images={false} />
          <p className="text-xs text-muted-foreground">
            Written by {summary.provider}, {ago(summary.createdAt, now)} ago. It can be wrong; check it against the
            source.
          </p>
        </div>
      ) : (
        !write.isPending && <p className="text-sm text-muted-foreground">No summary yet.</p>
      )}
    </Section>
  );
}
