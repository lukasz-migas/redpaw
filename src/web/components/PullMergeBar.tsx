/**
 * The bar over a list of pull requests with some of them ticked: merge them all after one
 * confirmation (ADR 0033). How they stand is read from GitHub when asked, as the list may be old,
 * and only the green ones go into the batch.
 */

import { useMutation } from "@tanstack/react-query";
import { GitMerge, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { notReady } from "../../shared/depUpdates.ts";
import type { FoundPull, MergePreview } from "../../shared/types.ts";
import { greenMergeKey, readMergePreviews, useConfig } from "../api.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { ErrorText } from "./form.tsx";
import { type MergeBatch, MergeBatchDialog } from "./MergeBatchDialog.tsx";

/**
 * The batch for the picked pull requests, from how they stand now: the ready ones, by repo and the
 * oldest first, and the rest with why they are left out. One going into the branch of another picked
 * one is left out: once that one is merged, its commits would land on a finished branch.
 */
export function pickedBatch(
  picked: Pick<FoundPull, "slug" | "number" | "title">[],
  previews: MergePreview[],
): MergeBatch {
  const now = new Map(previews.map((preview) => [greenMergeKey(preview.slug, preview.number), preview]));
  const pulls: MergePreview[] = [];
  const skipped: NonNullable<MergeBatch["skipped"]> = [];
  const sorted = [...picked].sort((a, b) => a.slug.localeCompare(b.slug) || a.number - b.number);
  for (const { slug, number, title } of sorted) {
    const preview = now.get(greenMergeKey(slug, number));
    const parent = previews.find((other) => other.slug === preview?.slug && other.ownHeadRef === preview.baseRef);
    const why = !preview
      ? "GitHub could not read it"
      : (notReady(preview) ?? (parent ? `goes into the branch of #${parent.number}, which is also selected` : null));
    if (preview && why === null) pulls.push(preview);
    else skipped.push({ slug, number, title, why: why ?? "" });
  }
  const count = `${pulls.length} ${pulls.length === 1 ? "pull request" : "pull requests"}`;
  return {
    action: "picked",
    title: pulls.length > 0 ? `Merge ${count}` : "None of these can be merged now",
    pulls,
    skipped,
  };
}

/** What can be done with the ticked pull requests, all of them open; nothing shows while none is ticked. */
export function PullMergeBar({ selected, onClear }: { selected: FoundPull[]; onClear: () => void }) {
  const [batch, setBatch] = useState<MergeBatch | null>(null);
  const read = useMutation({
    mutationFn: async (picked: FoundPull[]) => pickedBatch(picked, await readMergePreviews(picked)),
    onSuccess: setBatch,
  });
  const shortcuts = useConfig()?.shortcuts;
  // with none ticked it is left to the row moved to
  useShortcut("listMerge", () => {
    if (selected.length === 0) return false;
    if (!read.isPending) read.mutate(selected);
    return true;
  });
  return (
    <>
      {selected.length > 0 && (
        <section aria-label="Selected pull requests" className="space-y-2 rounded-lg border bg-muted/40 p-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-1 text-sm font-medium tabular-nums" aria-live="polite">
              {selected.length} selected
            </span>
            <Button
              size="control"
              disabled={read.isPending}
              title={`Merge the selected pull requests${shortcutHint(shortcuts?.listMerge ?? [])}`}
              onClick={() => read.mutate(selected)}
            >
              <GitMerge /> {read.isPending ? "Checking" : `Merge ${selected.length}`}
            </Button>
            <Button variant="ghost" size="control" className="ml-auto" disabled={read.isPending} onClick={onClear}>
              <X /> Clear
            </Button>
          </div>
          <ErrorText error={read.error} />
        </section>
      )}
      {/* stays when the last ticked one is merged and leaves the list, to show how the batch went */}
      <MergeBatchDialog batch={batch} onClose={() => setBatch(null)} />
    </>
  );
}
