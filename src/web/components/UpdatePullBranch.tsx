import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { PullSummary } from "../../shared/types.ts";
import { post } from "../api.ts";
import { searchesChanged } from "../searchCache.ts";
import { tracked } from "../toast.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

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
  size: "xs" | "sm";
}) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { number, baseRef, headRef, headSha } = pull;
  const update = useMutation({
    mutationFn: (headSha: string) =>
      tracked(
        () => post("/api/pull/update-branch", { slug, number, headSha }),
        `Updating the branch of #${number}`,
        `Requested a branch update for #${number}`,
        { history: true },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["behind"] });
      void client.invalidateQueries({ queryKey: ["pull", slug.toLowerCase(), number] });
      searchesChanged(client);
    },
  });
  if (
    pull.isDraft ||
    pull.mergeable !== "MERGEABLE" ||
    behind === null ||
    behind <= 0 ||
    !headSha ||
    (update.isSuccess && update.variables === headSha)
  ) {
    return null;
  }
  const label = "Update PR branch";
  return (
    <>
      <Button
        variant="outline"
        size={size}
        className="shrink-0"
        disabled={disabled || update.isPending}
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
        disabled={disabled || update.isPending}
        onConfirm={() => {
          setConfirming(false);
          update.mutate(headSha);
        }}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
