import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { PullSummary } from "../../shared/types.ts";
import { isQueued, post, queuedOutcome, RequestError } from "../api.ts";
import { searchesChanged } from "../searchCache.ts";
import { tracked } from "../toast.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

/** Give GitHub time to apply the accepted request before reading the branches again. */
const UPDATE_REFRESH_MS = 5_000;

/** Ask before bringing the PR's base into its branch on GitHub. */
export function UpdatePullBranch({
  slug,
  pull,
  behind,
  disabled,
  size,
}: {
  slug: string;
  pull: Pick<PullSummary, "number" | "baseRef" | "headRef" | "headSha" | "mergeable" | "isDraft">;
  behind: number | null;
  disabled: boolean;
  size: "xs" | "control";
}) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { number, baseRef, headRef, headSha } = pull;
  const mutationKey = ["update-pull-branch", slug.toLowerCase(), number, baseRef, headSha];
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ["behind"] }),
      client.invalidateQueries({ queryKey: ["pull", slug.toLowerCase(), number] }),
    ]);
  const update = useMutation({
    mutationKey,
    mutationFn: () =>
      tracked(
        () => post<unknown>("/api/pull/update-branch", { slug, number, headSha, baseRef }),
        `Updating the branch of #${number}`,
        (answer) => (isQueued(answer) ? queuedOutcome(answer) : `Requested a branch update for #${number}`),
        { history: true },
      ),
    onSuccess: async (answer) => {
      if (isQueued(answer)) return;
      searchesChanged(client);
      await new Promise<void>((resolve) => setTimeout(resolve, UPDATE_REFRESH_MS));
      await refresh();
    },
    onError: (error) => (error instanceof RequestError && error.status === 409 ? refresh() : undefined),
  });
  if (pull.isDraft || pull.mergeable !== "MERGEABLE" || behind === null || behind <= 0 || !headSha || !baseRef) {
    return null;
  }
  const label = "Update PR branch";
  return (
    <>
      <Button
        variant="outline"
        size={size}
        className="shrink-0"
        disabled={disabled || pending}
        title={`Merge ${baseRef} into ${headRef} on GitHub`}
        onClick={() => setConfirming(true)}
      >
        <RefreshCw /> {label}
      </Button>
      <ConfirmDialog
        open={confirming}
        title={`Update the branch of pull request #${number}?`}
        description={
          <>
            GitHub will merge <code>{baseRef}</code> into <code>{headRef}</code>.
          </>
        }
        confirmLabel={label}
        disabled={disabled || pending}
        onConfirm={() => {
          setConfirming(false);
          update.mutate();
        }}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
