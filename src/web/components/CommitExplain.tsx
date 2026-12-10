/** "Explain this commit": an AI explanation of one commit, written on request and kept by its sha. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AI_PROVIDERS, type Summary } from "../../shared/types.ts";
import { ago, post, useConfig } from "../api.ts";
import { ErrorText } from "./form.tsx";
import { Markdown } from "./Markdown.tsx";

/** Shows the explanation written earlier and a button to write one; nothing while AI summaries are off. */
export function CommitExplain({ path, sha, now }: { path: string; sha: string; now: number }) {
  const client = useQueryClient();
  const config = useConfig();
  const enabled = config !== undefined && config.summaryAi.provider !== "none";
  const key = ["commit-explain", sha];
  const saved = useQuery({
    queryKey: key,
    queryFn: async () => {
      const response = await fetch(`/api/git/explain?sha=${sha}`);
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error ?? response.statusText);
      return body as { summary: Summary | null };
    },
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const write = useMutation({
    mutationFn: () => post<{ summary: Summary }>("/api/git/explain", { path, sha }),
    onSuccess: (data) => client.setQueryData(key, data),
  });
  if (!config || !enabled) return null;
  const summary = saved.data?.summary ?? null;

  return (
    <div className="space-y-1.5 rounded-lg border bg-card p-2">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Sparkles className="size-3.5" />
        {summary ? `Explained by ${summary.provider}, ${ago(summary.createdAt, now)} ago` : "AI explanation"}
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto"
          disabled={write.isPending}
          title={`Sends the message and diff of this commit to ${AI_PROVIDERS[config.summaryAi.provider]}`}
          onClick={() => write.mutate()}
        >
          {write.isPending ? "Writing" : summary ? "Explain again" : "Explain this commit"}
        </Button>
      </div>
      <ErrorText error={write.error ?? saved.error} history={Boolean(write.error)} />
      {summary && <Markdown text={summary.text} images={false} />}
    </div>
  );
}
