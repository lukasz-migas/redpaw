/** An AI summary of a pull request, a failed run or a failed step, written on request and kept (ADR 0011). */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { AI_PROVIDERS, type Summary, type SummaryKind } from "../../shared/types.ts";
import { ago, post, summaryQueryKey, useConfig, useSummary } from "../api.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { ErrorText } from "./form.tsx";
import { Markdown } from "./Markdown.tsx";
import { Section } from "./Section.tsx";

const SENT: Record<SummaryKind, string> = {
  pull: "the title, description and diff of this pull request",
  run: "the failed steps and the end of the logs of this run",
  step: "the end of this step's log (at most about 6 thousand tokens), its earlier error lines and the job's test failures",
};

const TITLE: Record<SummaryKind, string> = { pull: "AI summary", run: "Why it failed", step: "Why this step failed" };
const ACTION: Record<SummaryKind, string> = { pull: "Summarise", run: "Explain failure", step: "Explain with AI" };
const NONE: Record<SummaryKind, string> = {
  pull: "No summary yet.",
  run: "Not explained yet.",
  step: "",
};

/**
 * Shows the summary made earlier for `subject`, and a button to write one. Renders nothing while
 * AI summaries are off in the settings.
 */
export function SummaryPanel({
  kind,
  slug,
  id,
  step,
  subject,
  now,
  header,
}: {
  kind: SummaryKind;
  slug: string;
  /** Pull request number, run id, or job id. */
  id: number;
  /** The number of the step to explain, for a "step". */
  step?: number;
  /** What a summary is made from: the head commit, "runId:attempt" or "jobId:step". A new one starts empty. */
  subject: string;
  now: number;
  /** Drawn in place of the section's heading, such as a control the page puts there. */
  header?: ReactNode;
}) {
  const client = useQueryClient();
  const config = useConfig();
  const enabled = config !== undefined && config.summaryAi.provider !== "none";
  const saved = useSummary(kind, slug, subject, enabled);
  const write = useMutation({
    mutationFn: () => post<{ summary: Summary; subject: string }>("/api/summary", { kind, slug, id, step }),
    onSuccess: (data) => {
      client.setQueryData(summaryQueryKey(kind, slug, data.subject), { summary: data.summary });
      // the server read a newer commit or attempt than this page shows, so the page catches up to it
      if (data.subject !== subject && kind !== "step") {
        client.invalidateQueries({ queryKey: [kind, slug.toLowerCase(), id] });
      }
    },
  });
  useShortcut("explainFailure", () => {
    if (kind === "run" && enabled && !write.isPending) write.mutate();
  });
  if (!config || !enabled) return null;

  const summary = saved.data?.summary ?? null;
  const provider = AI_PROVIDERS[config.summaryAi.provider];
  return (
    <Section
      title={TITLE[kind]}
      header={header}
      aside={
        <Button
          variant="ghost"
          // as high as the control in the header, small beside a heading
          size={header ? "control" : "xs"}
          disabled={write.isPending}
          title={`Sends ${SENT[kind]} to ${provider}${kind === "run" ? shortcutHint(config.shortcuts.explainFailure) : ""}`}
          onClick={() => write.mutate()}
        >
          <Sparkles /> {write.isPending ? "Writing" : summary ? "Write again" : ACTION[kind]}
        </Button>
      }
    >
      {write.isPending && <p className="text-sm text-muted-foreground">Asking {provider}. This can take a minute.</p>}
      <ErrorText error={write.error} className="text-sm" history />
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
        !write.isPending && NONE[kind] && <p className="text-sm text-muted-foreground">{NONE[kind]}</p>
      )}
    </Section>
  );
}
